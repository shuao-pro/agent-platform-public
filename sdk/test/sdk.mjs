#!/usr/bin/env node
/**
 * SDK 自己的回归。
 *
 *   node sdk/test/sdk.mjs
 *
 * 守的是三件事，而不是「调用能返回点什么」：
 *   1. **不重算**：关键路径 / 并行度来自控制台的回答，SDK 原样搬运。
 *   2. **错误有形状**：404 / 401 / 路径穿越 / 超时，都要是带 code 的 SdkError，
 *      调用方（通常是模型）能据此决定重试还是改参数。
 *   3. **run({wait}) 真能等到收尾**：用一条 shell 计划真跑一次编排器 ——
 *      这条是唯一会 spawn 子进程的用例，也是唯一能证明「等」不是空转的用例。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startConsole } from '../../orchestrator/console/server.mjs';
import { Platform, SdkError } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + String((err && err.message) || err).split('\n')[0]);
    process.exitCode = 1;
  }
}

const quiet = () => {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => quiet() };
};

const stubGateway = {
  url: 'http://stub.invalid:0',
  health: async () => ({ ok: false, error: 'stub: no node' }),
  listWorkers: async () => ({ workers: [] }),
  listTasks: async () => ({ tasks: [] }),
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-test-'));
const plansDir = path.join(root, 'plans');
const stateDir = path.join(root, 'state');
const artifactDir = path.join(root, 'artifacts');
fs.mkdirSync(plansDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const PLAN_ID = 'sdk-fixture';
fs.writeFileSync(path.join(plansDir, PLAN_ID + '.json'), JSON.stringify({
  plan_id: PLAN_ID,
  max_concurrency: 2,
  tasks: [
    { task_id: 'build', prompt: 'echo SDK_BUILD_OK', runtime: 'local_shell', expect: 'SDK_BUILD_OK', timeout_s: 60 },
    { task_id: 'verify', prompt: 'echo SDK_VERIFY_OK', runtime: 'local_shell', expect: 'SDK_VERIFY_OK', timeout_s: 60, depends_on: ['build'] },
  ],
}, null, 2));

// 未跑过的计划：progress.final 必须是 false，wait 才有东西可等。
fs.writeFileSync(path.join(plansDir, 'sdk-idle.json'), JSON.stringify({
  plan_id: 'sdk-idle',
  tasks: [{ task_id: 'only', prompt: 'echo IDLE', runtime: 'local_shell' }],
}, null, 2));

const OUT = path.join(artifactDir, PLAN_ID, 'build', 'out.txt');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, 'hello from build\n');
fs.writeFileSync(path.join(artifactDir, PLAN_ID, 'build', 'blob.bin'), Buffer.from([0, 1, 2, 255]));

const app = await startConsole({
  host: '127.0.0.1',
  port: 0,
  plansDir,
  stateDir,
  artifactDir,
  gateway: stubGateway,
  log: quiet(),
  watch: false,
  connectEvents: false,
  allowRun: true,
});

const url = app.url;
const ap = new Platform({ url });

await ok('meta / plans / plan 三件套都拿得到', async () => {
  const meta = await ap.meta();
  assert.equal(meta.name, 'agent-platform console');
  const plans = await ap.plans();
  const ids = plans.map((p) => p.id).sort();
  assert.deepEqual(ids, [PLAN_ID, 'sdk-idle']);
  const d = await ap.plan(PLAN_ID);
  assert.equal(d.progress.total, 2);
  assert.equal(d.progress.final, false);
  // 关键路径由控制台算好：SDK 只搬运，不重算。
  assert.ok(Array.isArray(d.critical_path.chain));
});

await ok('未知计划是 404 + code=unknown_plan', async () => {
  await assert.rejects(() => ap.plan('no-such-plan'), (err) => {
    assert.ok(err instanceof SdkError);
    assert.equal(err.status, 404);
    assert.equal(err.code, 'unknown_plan');
    return true;
  });
});

await ok('产物：列表 + 文本 + 二进制 + 路径穿越', async () => {
  const files = await ap.artifacts(PLAN_ID);
  assert.equal(files.length, 2);
  const hit = files.find((f) => f.rel === 'out.txt');
  const text = await ap.artifact(PLAN_ID, hit);
  assert.equal(text.text, 'hello from build\n');
  assert.match(text.contentType, /text\/plain/);
  const bin = await ap.artifact(PLAN_ID, { task_id: 'build', rel: 'blob.bin' });
  assert.equal(bin.text, undefined);
  assert.equal(bin.bytes, 4);
  await assert.rejects(() => ap.artifact(PLAN_ID, '../escape.txt'), (err) => {
    assert.ok(err instanceof SdkError);
    assert.ok([400, 404].includes(err.status), '穿越必须被拒，实际 ' + err.status);
    return true;
  });
});

// 这条用例还兼当「干净检出」的探针：它跑的是 local_shell，默认工作目录是 runtime/build，
// 而 runtime/ 被 gitignore —— 干净检出里它不存在。曾经因此报出极误导的
// 'spawnSync cmd.exe ENOENT'（缺的是 cwd，不是 cmd.exe），本机因为目录早就在而看不出来。
await ok('run({wait}) 等到收尾，任务真的跑完了', async () => {
  const r = await ap.run(PLAN_ID, { wait: true, timeoutMs: 120000, pollMs: 200 });
  assert.ok(r.pid > 0);
  assert.equal(r.detail.progress.final, true);
  assert.equal(r.detail.progress.done, 2);
  const byId = Object.fromEntries(r.detail.tasks.map((t) => [t.id, t]));
  // 失败时把每个任务的状态带出来：只说「不相等」的话，下次再红还得重跑一遍才知道是哪种不相等。
  const seen = r.detail.tasks.map((t) => t.id + '=' + t.status + (t.error ? '(' + String(t.error).slice(0, 80) + ')' : '')).join(' ');
  assert.equal(byId.build.status, 'completed', seen);
  assert.equal(byId.verify.status, 'completed', seen);
});

await ok('wait 超时抛 timeout，并把最后一次详情带出来', async () => {
  await assert.rejects(() => ap.wait('sdk-idle', { timeoutMs: 50, pollMs: 20 }), (err) => {
    assert.ok(err instanceof SdkError);
    assert.equal(err.code, 'timeout');
    assert.ok(err.body && err.body.progress, '超时要带上最后一次详情');
    return true;
  });
});

await ok('logs / timeline 的形状', async () => {
  const l = await ap.logs(PLAN_ID);
  assert.ok(Array.isArray(l.lines));
  assert.ok(l.lines.length > 0, '刚跑过，控制台应该有输出行');
  assert.equal(typeof l.last_seq, 'number');
  // 时间线是「合并后的对象」，不是裸数组：events（台账 + 节点事件）+ window + node_errors。
  const tl = await ap.timeline(PLAN_ID);
  assert.ok(Array.isArray(tl.events));
  assert.ok(tl.events.length > 0, '跑过之后时间线里应该有事');
  assert.ok(tl.window && typeof tl.window.from === 'number');
  assert.ok('node_errors' in tl, '节点拉不到事件时要如实说，不能假装空');
});

await ok('stop 一个没在跑的计划：409 not_running，不是静默成功', async () => {
  // 用「从没启动过」的 sdk-idle，而不是刚跑完的那个：编排出终态后进程还要收尾退出，
  // 那一小段时间里 stop 会成功（它停的是一个真在跑的进程）。CI 上就撞到过这个竞态。
  await assert.rejects(() => ap.stop('sdk-idle'), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'not_running');
    return true;
  });
});

await ok('token 对不上是 401，说清是令牌问题', async () => {
  const locked = await startConsole({
    host: '127.0.0.1', port: 0, plansDir, stateDir, artifactDir,
    gateway: stubGateway, log: quiet(), watch: false, connectEvents: false, allowRun: false, token: 'sekret',
  });
  try {
    const noToken = new Platform({ url: locked.url });
    await assert.rejects(() => noToken.meta(), (err) => {
      assert.equal(err.status, 401);
      assert.match(err.message, /token/i);
      return true;
    });
    const withToken = new Platform({ url: locked.url, token: 'sekret' });
    assert.equal((await withToken.meta()).name, 'agent-platform console');
  } finally {
    await locked.close();
  }
});

await ok('discover 能在指定端口段里认出控制台', async () => {
  // 控制台自己给的 url 带尾斜杠，Platform 会抹掉；比的时候按抹掉的算。
  const found = await Platform.discover({ from: Number(new URL(url).port), span: 1 });
  assert.equal(found.url, url.replace(/\/+$/, ''));
  const dead = await freePort();
  await assert.rejects(() => Platform.discover({ from: dead, span: 1 }), (err) => {
    assert.equal(err.code, 'no_console');
    return true;
  });
});

await ok('subscribe 拿到 hello 帧，close 后 done 结束', async () => {
  const events = [];
  const sub = ap.subscribe((ev) => events.push(ev), {});
  try {
    const t0 = Date.now();
    while (!events.length && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    assert.ok(events.length > 0, '没收到任何事件');
    assert.equal(events[0].event, 'stream.open');
  } finally {
    sub.close();
  }
  const reason = await sub.done;
  assert.ok(reason === null || typeof reason === 'object');
});

await ok('validate 用的是协议层那份 schema：未知字段拒收', async () => {
  const good = { plan_id: 'x', tasks: [{ task_id: 'a', prompt: 'echo a', runtime: 'local_shell' }] };
  assert.equal((await ap.validate(good)).ok, true);
  const bad = { plan_id: 'x', name: 'nope', tasks: [{ task_id: 'a', prompt: 'echo a', runtime: 'local_shell' }] };
  const r = await ap.validate(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
  // 环：schema 合法，但拓扑不合法 —— 必须在校验阶段就拦住，别等到编排器。
  const cyc = { plan_id: 'c', tasks: [
    { task_id: 'a', prompt: 'echo a', runtime: 'local_shell', depends_on: ['b'] },
    { task_id: 'b', prompt: 'echo b', runtime: 'local_shell', depends_on: ['a'] },
  ] };
  const rc = await ap.validate(cyc);
  assert.equal(rc.ok, false);
  assert.match(rc.errors[0].message, /cycle/);
});

await ok('writePlan 落盘到指定目录，重复写要显式 overwrite', async () => {
  const dir = path.join(root, 'plans2');
  const doc = { plan_id: 'written', tasks: [{ task_id: 'a', prompt: 'echo A', runtime: 'local_shell' }] };
  const w = await ap.writePlan(doc, { dir });
  assert.equal(w.id, 'written');
  assert.ok(fs.existsSync(w.file));
  assert.equal(JSON.parse(fs.readFileSync(w.file, 'utf8')).plan_id, 'written');
  await assert.rejects(() => ap.writePlan(doc, { dir }), (err) => {
    assert.equal(err.code, 'exists');
    return true;
  });
  assert.ok((await ap.writePlan(doc, { dir, overwrite: true })).file);
  await assert.rejects(
    () => ap.writePlan({ plan_id: 'bad', tasks: [] }, { dir }),
    (err) => { assert.equal(err.code, 'invalid_plan'); return true; },
  );
});

await ok('节点不可达时错误是 unreachable，不是崩栈', async () => {
  const offline = new Platform({ url, nodeUrl: 'http://127.0.0.1:1', nodeToken: '' });
  await assert.rejects(() => offline.health(), (err) => {
    assert.match(String(err.message), /unreachable/i);
    return true;
  });
});

await app.close();
fs.rmSync(root, { recursive: true, force: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

console.log('');
console.log('sdk: ' + passed + ' assertions hold' + (process.exitCode ? '，有失败' : ''));
process.exit(process.exitCode || 0);
