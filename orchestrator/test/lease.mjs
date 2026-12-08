#!/usr/bin/env node
/**
 * 控制面租约判定回归：什么才算「不知道它怎么样了」。
 *
 *   node orchestrator/test/lease.mjs
 *
 * 这是全仓唯一一处「判错了就会把一条跑了半小时的任务重跑一遍」的地方，
 * 而重跑等于把副作用再放一次。所以判定被抽成纯函数，在这里逐条钉死：
 * 联系不上算 suspect 但不是失败；能联系上但心跳停了另算；没有证据不定罪。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assessContact, describeSuspect, suspectable, SUSPECT_AFTER_MS } from '../lease.mjs';
import { Ledger } from '../../core/ledger.mjs';
import { readyTasks, TERMINAL_STATUS } from '../../core/plan.mjs';

let pass = 0;
function ok(name, fn) {
  try {
    fn();
    pass++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + (err && err.message));
    throw err;
  }
}

const T = 45000;
const nowMs = 1_800_000_000_000;
const runningRow = (beatAgeMs) => ({
  status: 'running',
  heartbeat_at: beatAgeMs === null ? null : (nowMs - beatAgeMs) / 1000,
});

try {
  ok('从未联系上：suspect/unreachable，且明确是 contact 侧的证据', () => {
    const c = assessContact({ lastSeenMs: 0, row: null, nowMs });
    assert.equal(c.state, 'suspect');
    assert.equal(c.reason, 'unreachable');
    assert.equal(c.fence, 'contact');
    assert.equal(c.age_ms, -1);
    assert.match(c.detail, /never contacted/);
  });

  ok('刚联系上且心跳新鲜：ok', () => {
    const c = assessContact({ lastSeenMs: nowMs - 500, row: runningRow(3000), nowMs });
    assert.equal(c.state, 'ok');
    assert.equal(c.reason, null);
  });

  ok('联系中断超过阈值：suspect，年龄以秒说清', () => {
    const c = assessContact({ lastSeenMs: nowMs - 60000, row: null, nowMs });
    assert.equal(c.state, 'suspect');
    assert.equal(c.reason, 'unreachable');
    assert.equal(c.age_ms, 60000);
    assert.match(c.detail, /no contact for 60s/);
  });

  ok('阈值边界：恰好等于阈值仍算 ok（> 才判失联）', () => {
    assert.equal(assessContact({ lastSeenMs: nowMs - T, row: runningRow(1000), nowMs, suspectAfterMs: T }).state, 'ok');
    assert.equal(assessContact({ lastSeenMs: nowMs - T - 1, row: runningRow(1000), nowMs, suspectAfterMs: T }).state, 'suspect');
  });

  ok('能联系上但活心跳停了：suspect/lease_stalled，fence 是 lease 不是 contact', () => {
    const c = assessContact({ lastSeenMs: nowMs - 100, row: runningRow(90000), nowMs });
    assert.equal(c.state, 'suspect');
    assert.equal(c.reason, 'lease_stalled');
    assert.equal(c.fence, 'lease');
    assert.equal(c.age_ms, 90000);
    assert.match(c.detail, /heartbeat 90s ago/);
  });

  ok('心跳字段缺失（老台账、刚迁移）不定罪：没有证据就当 ok', () => {
    const c = assessContact({ lastSeenMs: nowMs - 100, row: runningRow(null), nowMs });
    assert.equal(c.state, 'ok');
  });

  ok('已结束的任务即便心跳很旧也不算 suspect（它没有心跳是正常的）', () => {
    const c = assessContact({ lastSeenMs: nowMs - 100, row: { status: 'completed', heartbeat_at: (nowMs - 900000) / 1000 }, nowMs });
    assert.equal(c.state, 'ok');
  });

  ok('verifying 里的任务不因心跳停被误判（它等的是判定，不是执行）', () => {
    const c = assessContact({ lastSeenMs: nowMs - 100, row: { status: 'verifying', heartbeat_at: (nowMs - 900000) / 1000 }, nowMs });
    assert.equal(c.state, 'ok');
  });

  ok('describeSuspect 的措辞带原因与细节，且对 ok 返回空串', () => {
    const c = assessContact({ lastSeenMs: 0, row: null, nowMs });
    const line = describeSuspect(c);
    assert.match(line, /suspect\(unreachable\)/);
    assert.match(line, /never contacted/);
    assert.equal(describeSuspect({ state: 'ok' }), '');
  });

  ok('suspect 覆盖非终态，但绝不覆盖终态', () => {
    assert.equal(suspectable('running'), true);
    assert.equal(suspectable('verifying'), true);
    assert.equal(suspectable('suspect'), true);
    for (const st of TERMINAL_STATUS) assert.equal(suspectable(st), false);
  });

  ok('suspect 不是终态：计划不会因此收尾', () => {
    assert.equal(TERMINAL_STATUS.has('suspect'), false);
  });

  ok('台账：suspect 字段随计划落盘、重新载入后仍在', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lease-cp-'));
    try {
      const tasks = [{ id: 'a', depends_on: [] }, { id: 'b', depends_on: ['a'] }];
      const l = new Ledger({ planId: 'p', dir, tasks });
      l.load();
      const s = l.get('a');
      assert.equal(s.status, 'pending');
      assert.equal(s.lease_token, null);
      assert.equal(s.suspect_since, null);
      s.status = 'suspect';
      s.suspect_since = 12345;
      s.suspect_reason = 'unreachable';
      s.lease_token = 'tok-1';
      s.gateway_task_id = 'gw-1';
      l.save();

      const l2 = new Ledger({ planId: 'p', dir, tasks });
      const back = l2.load().tasks.a;
      assert.equal(back.status, 'suspect');
      assert.equal(back.suspect_since, 12345);
      assert.equal(back.suspect_reason, 'unreachable');
      assert.equal(back.lease_token, 'tok-1');
      assert.equal(back.gateway_task_id, 'gw-1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  ok('suspect 的任务不会被重新派发（只有 pending 才就绪）', () => {
    const tasks = [{ id: 'a', depends_on: [] }, { id: 'b', depends_on: ['a'] }];
    const state = { tasks: { a: { status: 'suspect', depends_on: [], next_attempt_at: 0 }, b: { status: 'pending', depends_on: ['a'], next_attempt_at: 0 } } };
    assert.deepEqual(readyTasks(tasks, state).map((t) => t.id), [], 'suspect 不能被重跑，也不能让下游就绪');
  });

  ok('agent.mjs 里租约的默认值来自协议层，不是散落的魔法数字', async () => {
    const src = fs.readFileSync(new URL('../../nodes/mac/agent.mjs', import.meta.url), 'utf8');
    assert.match(src, /applyLeaseConfig/);
    assert.match(src, /DSH_LEASE_TTL_S/);
    assert.doesNotMatch(src, /LEASE_TTL_S\s*=\s*60;\s*\/\//, '默认值不该再写死在行内');
  });

  ok('SUSPECT_AFTER_MS 与控制面默认一致（45000）', () => {
    assert.equal(SUSPECT_AFTER_MS, 45000);
  });

  console.log('');
  console.log('orchestrator-lease: ' + pass + ' assertions hold');
} catch (err) {
  console.error(String((err && err.stack) || err));
  process.exitCode = 1;
}
