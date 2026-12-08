#!/usr/bin/env node
/**
 * SSE 帧编码/解码与流语义的回归。
 *
 *   node core/test/sse.mjs
 *
 * 这里守的是「两端理解必须一致」这件事本身：frame() 与 parseFrame() 必须
 * 互为逆运算，包括 data 里有换行、有冒号、有非 JSON 文本这些情况。它们一旦
 * 不对偶，表现是「连上了但永远没有事件」——最难在联调时发现的那类故障。
 */
import assert from 'node:assert/strict';
import { frame, parseFrame, startStream, sseStream, openEventStream } from '../sse.mjs';
import { serve } from '../http.mjs';

let pass = 0;
function ok(name, fn) {
  fn();
  pass++;
  console.log('ok    ' + name);
}

async function okAsync(name, fn) {
  await fn();
  pass++;
  console.log('ok    ' + name);
}

const roundtrip = (ev) => parseFrame(frame(ev).replace(/\n\n$/, ''));

ok('帧往返：基本字段', () => {
  const ev = { id: 7, event: 'task.started', data: { a: 1 } };
  assert.deepEqual(roundtrip(ev), { id: '7', event: 'task.started', data: { a: 1 } });
});

ok('帧往返：data 含换行（必须拆成多个 data: 行才不会被当成帧结束）', () => {
  const ev = { id: 1, event: 'x', data: { note: 'line1\nline2' } };
  const raw = frame(ev);
  assert.equal(raw.split('data: ').length - 1, 1, 'JSON 序列化后换行已转义');
  assert.deepEqual(roundtrip(ev).data, { note: 'line1\nline2' });
});

ok('帧往返：data 是纯文本（非 JSON）', () => {
  const ev = { id: 2, event: 'x', data: 'hello: world' };
  assert.deepEqual(roundtrip(ev), { id: '2', event: 'x', data: 'hello: world' });
});

ok('帧往返：没有 id/event 时也不出错', () => {
  assert.deepEqual(roundtrip({ data: { k: 1 } }), { id: undefined, event: undefined, data: { k: 1 } });
});

ok('解析：心跳注释返回 null（不能当成事件）', () => {
  assert.equal(parseFrame(': hb'), null);
  assert.equal(parseFrame(':live'), null);
});

ok('解析：容忍 \\r\\n 换行（代理可能改写）', () => {
  assert.deepEqual(parseFrame('id: 5\r\nevent: y\r\ndata: {"z":2}'), { id: '5', event: 'y', data: { z: 2 } });
});

ok('解析：多行 data 用换行拼接', () => {
  assert.deepEqual(parseFrame('data: {"a":\ndata: 1}'), { id: undefined, event: undefined, data: { a: 1 } });
});

// ---- 真起一个服务端，把 SSE 端到端跑一遍 ----

const subscribers = new Set();
let seq = 0;
const history = [];
function publish(type, data) {
  seq++;
  const ev = { seq, type, data };
  history.push(ev);
  for (const fn of subscribers) fn(ev);
}

const { port, close } = await serve({ host: '127.0.0.1', port: 0, name: 'sse-test' }, async (ctx) => {
  if (ctx.path === '/events') {
    await sseStream(ctx, {
      since: Number(ctx.query.get('since') || 0),
      replay: (from) => history.filter((e) => e.seq > from),
      subscribe: (fn) => {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
      heartbeatMs: 300,
      hello: { ok: true },
    });
    return;
  }
  if (ctx.path === '/emit') {
    publish('task.progress', { n: Number(ctx.query.get('n') || 0) });
    ctx.send(200, { seq });
    return;
  }
});

const got = [];
function collect(url) {
  return new Promise((resolve) => {
    const stream = openEventStream(url, {
      heartbeatMs: 300,
      idleTimeoutMs: 4000,
      onEvent: (ev) => got.push(ev),
      onError: () => resolve(),
    });
    setTimeout(() => {
      stream.close();
      resolve();
    }, 1200);
  });
}

await okAsync('端到端：先发事件再连，能收到历史（含 stream.open 握手）', async () => {
  history.length = 0;
  got.length = 0;
  seq = 0;
  publish('task.accepted', { id: 'a' });
  publish('task.started', { id: 'a' });
  await collect('http://127.0.0.1:' + port + '/events');
  const types = got.map((e) => e.event);
  assert.ok(types.includes('stream.open'), '应有握手事件');
  assert.deepEqual(got.filter((e) => e.event === 'task.accepted').length, 1);
  assert.deepEqual(got.filter((e) => e.event === 'task.started').length, 1);
});

await okAsync('端到端：since 只回放增量', async () => {
  history.length = 0;
  got.length = 0;
  seq = 0;
  publish('e1', { i: 1 });
  publish('e2', { i: 2 });
  await collect('http://127.0.0.1:' + port + '/events?since=1');
  const ids = got.filter((e) => e.id !== undefined).map((e) => Number(e.id));
  assert.deepEqual(ids, [2], 'since=1 只应回来 seq=2');
});

await okAsync('端到端：连上之后的新事件是实时的（不是靠轮询）', async () => {
  history.length = 0;
  got.length = 0;
  seq = 0;
  const p = collect('http://127.0.0.1:' + port + '/events');
  await new Promise((r) => setTimeout(r, 250)); // 等它连上
  const t0 = Date.now();
  publish('task.completed', { id: 'live' });
  await new Promise((r) => setTimeout(r, 250));
  const hit = got.find((e) => e.event === 'task.completed');
  assert.ok(hit, '应收到实时推送');
  assert.ok(Date.now() - t0 < 900, '应接近即时，实际 ' + (Date.now() - t0) + 'ms');
  await p;
});

const waitFor = async (fn, ms = 4000, step = 50) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return fn();
};

await okAsync('清理：客户端断开后订阅者被移除（否则订阅者会越积越多）', async () => {
  // 前面的用例刚断，先等它退干净，这样「订阅数归零」是唯一解释。
  assert.ok(await waitFor(() => subscribers.size === 0), '前置：先前的连接应已退订，实际 ' + subscribers.size);

  const stream = openEventStream('http://127.0.0.1:' + port + '/events', { heartbeatMs: 300, idleTimeoutMs: 4000, onEvent: () => {} });
  await stream.ready;
  assert.ok(await waitFor(() => subscribers.size === 1), '连上后应恰好有 1 个订阅者，实际 ' + subscribers.size);

  stream.close();
  assert.ok(await waitFor(() => subscribers.size === 0), '断开后订阅者必须被移除，实际 ' + subscribers.size);
});

await close();
console.log('');
console.log('sse: ' + pass + ' assertions hold');
