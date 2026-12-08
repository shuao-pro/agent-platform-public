#!/usr/bin/env node
/**
 * 事件订阅层的回归：只订阅新事件、去重、断线重连、降级。
 *
 *   node orchestrator/test/events-connect.mjs
 *
 * 这里守的是「事件流坏掉时只能变慢，不能变错」这个性质：
 * 连不上要重试、重连要带游标、重连窗口里的重复 seq 不能交付两次。
 */
import assert from 'node:assert/strict';
import { serve } from '../../core/http.mjs';
import { sseStream } from '../../core/sse.mjs';
import { GatewayClient } from '../../core/gateway-client.mjs';
import { connectEvents } from '../events.mjs';

let pass = 0;
async function ok(name, fn) {
  await fn();
  pass++;
  console.log('ok    ' + name);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await sleep(25);
  }
  return fn();
}

// ---- 可控的假节点 ----
const subscribers = new Set();
const history = [];
let seq = 0;
let mode = 'ok'; // ok | 404
const sinceSeen = [];

function publish(taskId, type) {
  seq++;
  const ev = { seq, task_id: taskId, ts: Date.now() / 1000, type, payload: {}, event_id: 'fake#' + seq };
  history.push(ev);
  for (const fn of subscribers) fn(ev);
}

const server = await serve({ host: '127.0.0.1', port: 0, name: 'fake-node' }, async (ctx) => {
  if (ctx.path !== '/events') return ctx.send(404, {});
  if (mode === '404') return ctx.send(404, { error: 'no_events' });
  const since = ctx.query.get('since');
  sinceSeen.push(since);
  const from = since === 'latest' ? seq : Number(since || 0);
  await sseStream(ctx, {
    since: from,
    replay: (f) => history.filter((e) => e.seq > f),
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    hello: { since: from },
    heartbeatMs: 5000,
  });
});

const gw = new GatewayClient({ url: 'http://127.0.0.1:' + server.port });
const buses = [];
const track = (bus) => {
  buses.push(bus);
  return bus;
};

try {
  await ok('订阅后实时事件立刻到达，seq 递增', async () => {
    const got = [];
    const bus = track(connectEvents(gw, { onEvent: (ev) => got.push(ev) }));
    assert.ok(await waitFor(() => bus.state().connected), '应连上');
    publish('t1', 'task.started');
    publish('t1', 'task.completed');
    assert.ok(await waitFor(() => got.length === 2), '应收到 2 条，实际 ' + got.length);
    assert.deepEqual(got.map((e) => e.event), ['task.started', 'task.completed']);
    assert.equal(bus.state().lastSeq, seq);
    bus.close();
  });

  await ok('首次只订阅新事件（游标 latest，不回放历史）', async () => {
    for (let i = 0; i < 50; i++) publish('old', 'task.started');
    const got = [];
    sinceSeen.length = 0;
    const bus = track(connectEvents(gw, { onEvent: (ev) => got.push(ev) }));
    assert.ok(await waitFor(() => bus.state().connected));
    await sleep(200);
    assert.deepEqual(sinceSeen, ['latest'], '首次应用 latest，实际 ' + JSON.stringify(sinceSeen));
    assert.equal(got.length, 0, '不应回放历史，实际收到 ' + got.length);
    bus.close();
  });

  await ok('去重：同一 seq 不会被交付两次', async () => {
    const got = [];
    const bus = track(connectEvents(gw, { onEvent: (ev) => got.push(ev) }));
    assert.ok(await waitFor(() => bus.state().connected));
    publish('t2', 'task.started');
    assert.ok(await waitFor(() => got.length === 1));
    // 假装服务端又推了一遍同一个事件
    for (const fn of subscribers) fn(history[history.length - 1]);
    await sleep(150);
    const ids = got.map((e) => Number(e.id));
    assert.equal(new Set(ids).size, ids.length, '不得重复交付');
    bus.close();
  });

  await ok('降级：/events 404 时 connected 为 false（上层据此回退轮询）', async () => {
    mode = '404';
    const bus = track(connectEvents(gw, { onEvent: () => {} }));
    await sleep(400);
    assert.equal(bus.state().connected, false);
    assert.ok(bus.state().reconnects >= 1, '应尝试重连，实际 ' + bus.state().reconnects);
    bus.close();
    mode = 'ok';
  });

  await ok('恢复：节点回来后自己连回来并继续收事件', async () => {
    mode = '404';
    const got = [];
    const bus = track(connectEvents(gw, { onEvent: (ev) => got.push(ev) }));
    await sleep(300);
    assert.equal(bus.state().connected, false);
    mode = 'ok';
    assert.ok(await waitFor(() => bus.state().connected, 10000), '应自动重连');
    publish('t3', 'task.completed');
    assert.ok(await waitFor(() => got.length === 1), '重连后应恢复收事件');
    bus.close();
  });
} finally {
  for (const b of buses) {
    try {
      b.close();
    } catch {
      /* 已经关了 */
    }
  }
  await waitFor(() => subscribers.size === 0, 2000);
  server.server.closeAllConnections?.();
  await server.close();
}

console.log('');
console.log('events-connect: ' + pass + ' assertions hold');
