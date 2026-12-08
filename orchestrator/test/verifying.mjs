#!/usr/bin/env node
/**
 * 验收态回归（不需要 Mac 节点，CI 可跑）。
 *
 *   node orchestrator/test/verifying.mjs
 *
 * 这条测试守的是「跑完 != 跑对」这个性质本身，而不是某次端到端跑通。
 * 四个断言任何一条退化，控制面就会把「命令跑成功了」当成「结果是对的」：
 *   1. 协议层：verifying 不是终态，且只能落到 completed/failed
 *   2. 台账层：store 的 TERMINAL 不含 verifying
 *   3. 调度层：依赖仍停在 verifying 的任务不算就绪（下游不许提前跑）
 *   4. 恢复层：重启时 verifying 行不重跑（工作已做完，重跑会产生重复副作用）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { semantics } from '../../protocol/semantic.mjs';
import { readyTasks, TERMINAL_STATUS } from '../../core/plan.mjs';
import { TERMINAL, VERIFYING, COMPLETED, RUNNING, Store } from '../../nodes/mac/store.mjs';

let pass = 0;
function ok(name, fn) {
  fn();
  pass++;
  console.log('ok    ' + name);
}

const sem = semantics();

ok('协议：verifying 不是终态', () => {
  assert.equal(sem.status.verifying.terminal, false);
  assert.equal(sem.status.verifying.owner, 'control');
});

ok('协议：verifying 只能落到 completed/failed', () => {
  assert.deepEqual([...sem.status.verifying.next].sort(), ['completed', 'failed']);
});

ok('协议：running 可以进入 verifying', () => {
  assert.ok(sem.status.running.next.includes('verifying'));
});

ok('台账：TERMINAL 不含 verifying', () => {
  assert.ok(!TERMINAL.includes(VERIFYING), 'verifying 不能被当成终态');
  assert.deepEqual([...TERMINAL].sort(), ['cancelled', 'completed', 'failed']);
});

ok('调度：TERMINAL_STATUS 不含 verifying（计划不会以「未验收」判成结束）', () => {
  assert.ok(!TERMINAL_STATUS.has(VERIFYING));
});

ok('调度：依赖停在 verifying 时下游不就绪', () => {
  const tasks = [
    { id: 'a', prompt: 'x', runtime: 'shell', depends_on: [] },
    { id: 'b', prompt: 'y', runtime: 'shell', depends_on: ['a'] },
  ];
  const state = { tasks: { a: { status: VERIFYING, depends_on: [] }, b: { status: 'pending', depends_on: ['a'] } } };
  assert.deepEqual(readyTasks(tasks, state).map((t) => t.id), []);

  // 验收通过后下游才放行 —— 与上面的断言成对，防止 readyTasks 被改成「非 failed 即放行」。
  state.tasks.a.status = COMPLETED;
  assert.deepEqual(readyTasks(tasks, state).map((t) => t.id), ['b']);
});

ok('恢复：重启时 verifying 行不重跑，且保留已产生的输出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-'));
  const db = path.join(dir, 'agent.db');
  try {
    const store = new Store({ nodeId: 'test-node', dbPath: db });
    store.insertTask({ task_id: 'done-work', runtime: 'shell', prompt: 'x', cwd: dir, timeout_s: 5, attempt: 1, require_verification: true });
    store.updateTask('done-work', { status: VERIFYING, started_at: 1, result_text: 'work done' });
    store.insertTask({ task_id: 'mid-run', runtime: 'shell', prompt: 'x', cwd: dir, timeout_s: 5, attempt: 1 });
    store.updateTask('mid-run', { status: RUNNING, started_at: 1 });

    const rec = store.recoverOnBoot();
    assert.deepEqual(rec.awaiting_verdict, ['done-work']);
    const kept = store.fetchTask('done-work');
    assert.equal(kept.status, VERIFYING, 'verifying 不应被改回 queued');
    assert.equal(kept.result_text, 'work done', '重跑会重复副作用，已产生的输出必须保留');
    assert.equal(store.fetchTask('mid-run').status, 'queued', 'running 仍应重排');
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

ok('恢复：require_verification 随任务持久化', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-'));
  const db = path.join(dir, 'agent.db');
  try {
    const store = new Store({ nodeId: 'test-node', dbPath: db });
    store.insertTask({ task_id: 'with', runtime: 'shell', prompt: 'x', cwd: dir, timeout_s: 5, attempt: 1, require_verification: true });
    store.insertTask({ task_id: 'without', runtime: 'shell', prompt: 'x', cwd: dir, timeout_s: 5, attempt: 1 });
    assert.equal(store.fetchTask('with').require_verification, 1);
    assert.equal(store.fetchTask('without').require_verification, 0);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log('');
console.log('verifying: ' + pass + ' assertions hold');
