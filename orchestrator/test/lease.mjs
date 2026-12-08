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
import {
  assessContact, describeSuspect, suspectable, SUSPECT_AFTER_MS,
  decideSuspect, describePolicy, suspectDeadline, GRACE_MS, MIN_MS,
} from '../lease.mjs';
import { Ledger } from '../../core/ledger.mjs';
import { readyTasks, blockedReason, TERMINAL_STATUS } from '../../core/plan.mjs';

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

  /* ------------------------------------------- 升级阶梯：失联之后到底做什么 */

  const suspectC = { state: 'suspect', reason: 'unreachable', detail: 'no contact for 60s' };
  const okC = { state: 'ok', reason: null, detail: null };
  const TASK = { timeout_s: 60 };
  // 一次执行已经跑了两分钟，失联 10 秒；预算 = max(start+timeout+grace, since+min)
  const startedAt = nowMs - 120000;
  const suspectSince = nowMs - 10000;
  const base = { contact: suspectC, task: TASK, startedAt, suspectSince, nowMs };
  const deadline = suspectDeadline({ task: TASK, startedAt, suspectSince, graceMs: GRACE_MS, minMs: MIN_MS });

  ok('不是 suspect 就什么都不做（ok 时不升级，也不写日志）', () => {
    const d = decideSuspect({ ...base, contact: okC });
    assert.equal(d.action, 'wait');
    assert.equal(d.reason, 'not_suspect');
  });

  ok('策略 off：只标 suspect 永远等，节点忘了也不重排', () => {
    const d = decideSuspect({ ...base, policy: 'off', evidence: { reachable: true, forgotten: true } });
    assert.equal(d.action, 'wait');
    assert.equal(d.reason, 'policy_off');
  });

  ok('节点答「我没有这条任务」：立刻重排 —— 唯一不需要等到预算的路径', () => {
    const d = decideSuspect({ ...base, evidence: { reachable: true, forgotten: true } });
    assert.equal(d.action, 'requeue');
    assert.equal(d.reason, 'node_forgot_task');
    assert.match(d.detail, /task_not_found/);
  });

  ok('只记得「没连上」不算节点忘了它：网络错误不能当重排证据', () => {
    const d = decideSuspect({ ...base, evidence: { reachable: false, forgotten: true } });
    assert.equal(d.action, 'wait');
    assert.equal(d.reason, 'within_budget');
  });

  ok('预算内一律等，且说清等到什么时候（不猜）', () => {
    const d = decideSuspect(base);
    assert.equal(d.action, 'wait');
    assert.equal(d.reason, 'within_budget');
    assert.equal(d.deadline_ms, deadline);
    assert.match(d.detail, /budget until/);
  });

  ok('过了预算：请节点取消（状态变回已知，而不是继续猜）', () => {
    const d = decideSuspect({ ...base, nowMs: deadline + 1 });
    assert.equal(d.action, 'reclaim');
    assert.equal(d.reason, 'budget_exhausted');
    assert.ok(d.age_ms >= 0);
  });

  ok('过了预算但计划显式声明 retry_on_suspect：重排（唯一会重放副作用的分支）', () => {
    const d = decideSuspect({ ...base, nowMs: deadline + 1, retryOnSuspect: true });
    assert.equal(d.action, 'requeue');
    assert.equal(d.reason, 'budget_exhausted_optin');
  });

  ok('retry_on_suspect 不等于无视预算：预算内还是等', () => {
    const d = decideSuspect({ ...base, retryOnSuspect: true });
    assert.equal(d.action, 'wait');
  });

  ok('算不出预算（不知道何时开始、何时失联）就永远等，绝不猜', () => {
    const d = decideSuspect({ contact: suspectC, task: TASK, startedAt: null, suspectSince: null, nowMs });
    assert.equal(d.action, 'wait');
    assert.equal(d.reason, 'within_budget');
    assert.equal(d.deadline_ms, null);
    assert.match(d.detail, /no deadline computable/);
  });

  ok('预算取两个约束里较晚的那个：小 timeout_s 不会导致秒取消', () => {
    // timeout_s=1 → 运行时约束 now+1s+grace；「不知道」约束 now+min 更晚
    const tiny = { timeout_s: 1 };
    const dl = suspectDeadline({ task: tiny, startedAt: nowMs, suspectSince: nowMs, graceMs: 0, minMs: 300000 });
    assert.equal(dl, nowMs + 300000);
    // 反过来：timeout_s 很大时运行时约束更晚
    const big = { timeout_s: 3600 };
    const dl2 = suspectDeadline({ task: big, startedAt: nowMs, suspectSince: nowMs, graceMs: 60000, minMs: 1000 });
    assert.equal(dl2, nowMs + 3600000 + 60000);
  });

  ok('describePolicy 说清动作、原因与细节', () => {
    assert.match(describePolicy({ action: 'reclaim', reason: 'budget_exhausted', detail: 'past node timeout + grace' }), /^reclaim\(budget_exhausted\) — /);
    assert.equal(describePolicy(null), '');
  });

  ok('orphaned 是终态且挡住下游（依赖已死，与 failed/cancelled 同等对待）', () => {
    assert.equal(TERMINAL_STATUS.has('orphaned'), true);
    const tasks = [{ id: 'a', depends_on: [] }, { id: 'b', depends_on: ['a'] }];
    const state = { tasks: { a: { status: 'orphaned', depends_on: [] }, b: { status: 'pending', depends_on: ['a'] } } };
    const why = blockedReason(tasks, state);
    assert.match(String(why), /orphaned/);
  });

  console.log('');
  console.log('orchestrator-lease: ' + pass + ' assertions hold');
} catch (err) {
  console.error(String((err && err.stack) || err));
  process.exitCode = 1;
}
