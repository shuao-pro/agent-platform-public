#!/usr/bin/env node
/**
 * 节点租约回归：租约怎么铸造、怎么续、怎么归还，以及「什么样才算失联」。
 *
 *   node nodes/mac/test/lease.mjs
 *
 * 这一层的错都很贵：租约没换 → 控制面把第二次尝试当成第一次还在跑；
 * 心跳没续 → 一个跑了半小时的活被判失联；重启没清租约 → 死掉的执行
 * 看起来还活着。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, RUNNING, QUEUED, now } from '../store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lease-'));
const dbPath = path.join(dir, 'agent.db');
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

const store = new Store({ nodeId: 'n-lease', dbPath });

function seed(taskId, status = QUEUED) {
  store.insertTask({ task_id: taskId, runtime: 'shell', prompt: 'echo hi', cwd: dir, timeout_s: 30, attempt: 1 });
  if (status !== QUEUED) store.updateTask(taskId, { status, started_at: now() });
  return taskId;
}

try {
  ok('铸造租约：token 非空、过期时刻约等于 now+ttl、心跳打了一次点', () => {
    seed('t-start');
    const t0 = now();
    const token = store.startLease('t-start', 60);
    const row = store.fetchTask('t-start');
    assert.equal(row.lease_token, token);
    assert.ok(token.length >= 8, 'token 应该有足够熵');
    assert.ok(row.lease_until >= t0 + 59 && row.lease_until <= t0 + 61, 'lease_until 偏离 now+ttl');
    assert.ok(Math.abs(row.heartbeat_at - t0) < 1, 'heartbeat_at 应该就是现在');
  });

  ok('两次执行铸的租约必须不同（否则控制面看不出执行换人了）', () => {
    seed('t-two');
    const a = store.startLease('t-two', 60);
    const b = store.startLease('t-two', 60);
    assert.notEqual(a, b);
    assert.equal(store.fetchTask('t-two').lease_token, b);
  });

  ok('续租只动过期时刻与心跳，token 不变', () => {
    seed('t-renew');
    const token = store.startLease('t-renew', 5);
    store.updateTask('t-renew', { lease_until: now() - 100, heartbeat_at: now() - 100 });
    store.renewLease('t-renew', 60);
    const row = store.fetchTask('t-renew');
    assert.equal(row.lease_token, token);
    assert.ok(row.lease_until > now() + 50, '续租后应该重新有效');
    assert.ok(Math.abs(row.heartbeat_at - now()) < 1);
  });

  ok('归还租约：清 lease_until，但保留 token 作为「上次是谁跑的」', () => {
    seed('t-release', RUNNING);
    const token = store.startLease('t-release', 60);
    store.releaseLease('t-release');
    const row = store.fetchTask('t-release');
    assert.equal(row.lease_until, null);
    assert.equal(row.lease_token, token);
  });

  ok('失联判定只看心跳：心跳停了超过阈值才算，且只在 running 上算', () => {
    seed('t-stale', RUNNING);
    store.startLease('t-stale', 60);
    store.updateTask('t-stale', { heartbeat_at: now() - 100 });
    seed('t-fresh', RUNNING);
    store.startLease('t-fresh', 60);
    seed('t-queued', QUEUED); // 排队中不该有租约，也不该被判失联

    const stale = store.staleLeases(45000).map((r) => r.task_id);
    assert.deepEqual(stale, ['t-stale']);
  });

  ok('runningTasks 只回运行中的，排队的不算', () => {
    const ids = store.runningTasks().map((r) => r.task_id);
    assert.ok(ids.includes('t-stale'));
    assert.ok(!ids.includes('t-queued'));
  });

  ok('worker 注册表：注册、打点、按最后心跳算年龄', () => {
    store.registerWorker({ workerId: 'w-1', runtime: 'node', capabilities: ['events', 'lease'], pid: 4242 });
    let w = store.listWorkers().find((r) => r.worker_id === 'w-1');
    assert.ok(w, '注册后应该能查到');
    assert.deepEqual(w.capabilities, ['events', 'lease']);
    assert.equal(w.pid, 4242);
    assert.ok(w.beat_age_ms >= 0 && w.beat_age_ms < 1000);

    store.updateTask('t-stale', { heartbeat_at: now() - 100 });
    const oldBeat = now() - 30;
    store.db.prepare('UPDATE workers SET last_beat = ? WHERE worker_id = ?').run(oldBeat, 'w-1');
    w = store.listWorkers().find((r) => r.worker_id === 'w-1');
    assert.ok(w.beat_age_ms >= 29000 && w.beat_age_ms < 31000, 'heartbeat 年龄算错了: ' + w.beat_age_ms);

    store.beatWorker('w-1');
    w = store.listWorkers().find((r) => r.worker_id === 'w-1');
    assert.ok(w.beat_age_ms < 1000, '打点后应该立刻变新鲜');
  });

  ok('worker 注册表能分出活着与历史行，且能按年龄清理', () => {
    store.registerWorker({ workerId: 'w-alive', runtime: 'node', capabilities: [], pid: 1 });
    store.registerWorker({ workerId: 'w-dead', runtime: 'node', capabilities: [], pid: 2 });
    store.db.prepare('UPDATE workers SET last_beat = ? WHERE worker_id = ?').run(now() - 600, 'w-dead');

    const rows = store.listWorkers({ staleAfterMs: 45000 });
    assert.equal(rows.find((r) => r.worker_id === 'w-alive').alive, true);
    assert.equal(rows.find((r) => r.worker_id === 'w-dead').alive, false, '10 分钟没心跳的不该显示为活着');

    assert.equal(store.pruneWorkers({ olderThanS: 300 }), 1, '只该清掉超龄那一行');
    assert.equal(store.listWorkers().filter((r) => r.worker_id === 'w-dead').length, 0);
    assert.equal(store.listWorkers().filter((r) => r.worker_id === 'w-alive').length, 1, '活着的不许被清掉');
  });

  ok('重启恢复会清掉重排任务的租约（死掉的执行不能看起来还活着）', () => {
    seed('t-boot', RUNNING);
    store.startLease('t-boot', 60);
    const rec = store.recoverOnBoot();
    assert.ok(rec.requeued.includes('t-boot'));
    const row = store.fetchTask('t-boot');
    assert.equal(row.status, QUEUED);
    assert.equal(row.lease_until, null);
    assert.equal(row.heartbeat_at, null);
    assert.equal(row.attempt, 2, '重排必须让 attempt 前进');
  });

  ok('重启恢复不打扰 verifying（等判定，不是等执行）', () => {
    seed('t-verify', 'verifying');
    store.startLease('t-verify', 60);
    store.releaseLease('t-verify');
    const rec = store.recoverOnBoot();
    assert.ok(rec.awaiting_verdict.includes('t-verify'));
    assert.ok(!rec.requeued.includes('t-verify'));
    assert.equal(store.fetchTask('t-verify').status, 'verifying');
  });

  console.log('');
  console.log('lease: ' + pass + ' assertions hold');
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
