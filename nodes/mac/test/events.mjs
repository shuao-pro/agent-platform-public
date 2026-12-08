#!/usr/bin/env node
/**
 * 节点事件层回归：写库与推送的一致、游标语义、订阅生命周期。
 *
 *   node nodes/mac/test/events.mjs
 *
 * 这些性质一旦破掉，表现都很隐蔽：控制面看到的事件说 completed，
 * 去 get_task 却还是 running；或者断线重连后少了一段事件。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-events-'));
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

const store = new Store({ nodeId: 'n-test', dbPath });

try {
  ok('emit 返回事件 id，且立刻可被 eventsSince 读到（先落库再推送）', () => {
    const id = store.emit('t1', 'task.started', { a: 1 });
    assert.equal(id, 'n-test#1');
    const rows = store.eventsSince(0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].seq, 1);
    assert.ok(rows[0].ts > 0);
  });

  ok('订阅者收到的与回放出来的逐字段一致', () => {
    const seen = [];
    const off = store.subscribe((ev) => seen.push(ev));
    store.emit('t1', 'task.completed', { b: 2 });
    off();
    const back = store.eventsSince(1);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], back[0]);
  });

  ok('退订后不再收到', () => {
    const seen = [];
    const off = store.subscribe((ev) => seen.push(ev));
    off();
    store.emit('t1', 'task.ignored', {});
    assert.equal(seen.length, 0);
  });

  ok('某个订阅者抛错不会让 emit 失败（事件已落库这一事实不能被推送拖垮）', () => {
    const off = store.subscribe(() => {
      throw new Error('boom');
    });
    assert.doesNotThrow(() => store.emit('t1', 'task.x', {}));
    off();
  });

  ok('since 是「不含」语义（游标不回放已见过的事件）', () => {
    const all = store.eventsSince(0).map((e) => e.seq);
    assert.deepEqual(store.eventsSince(2).map((e) => e.seq), all.filter((s) => s > 2));
  });

  ok('seq 单调递增（客户端可以只靠 seq 去重和续传）', () => {
    const seqs = store.eventsSince(0).map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.equal(new Set(seqs).size, seqs.length);
  });

  ok('事件带 task_id（服务端可据此做 per-task 过滤）', () => {
    store.emit('alpha', 'task.started', {});
    store.emit('beta', 'task.started', {});
    const rows = store.eventsSince(0).filter((e) => e.task_id === 'alpha');
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((e) => e.task_id === 'alpha'));
  });
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log('');
console.log('events: ' + pass + ' assertions hold');
