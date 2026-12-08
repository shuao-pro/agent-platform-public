#!/usr/bin/env node
/**
 * Web 控制台的回归。
 *
 *   node orchestrator/console/test/console.mjs
 *
 * 守的是控制台自己的两类风险：
 *   1. 路径穿越 —— 静态目录和产物目录都接受 URL 里的相对路径，
 *      一旦 resolveInside 退化，一个 ?path=../../.credentials.yaml 就能读走宿主的密钥。
 *   2. 事件流 —— 控制台是 SSE 的唯一生产方，/api/stream 必须真的吐出 hello 帧，
 *      否则前端表现为「连上了但一片空白」。
 *
 * 不起网关、不跑计划：用桩 gateway + 临时目录，断言只看「控制台自己的行为」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startConsole } from '../server.mjs';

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

const quiet = () => {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => quiet() };
};

/**
 * fetch 的「bad port」名单（WHATWG fetch 规范）：Node 的 fetch 会直接拒发。
 * 临时端口是操作系统挑的，Windows 的临时端口范围是 49152–65535，但老配置
 * 会从 1024 起，偶尔正好落在 6000 / 6665–6669 / 10080 上 —— 那时整条用例
 * 会以 "fetch failed: bad port" 崩掉，看着像控制台坏了，其实是端口运气差。
 * 碰上就换一个端口重来，这是环境噪声，不该让断言语义去迁就它。
 */
const BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
async function startUsable(opts) {
  for (let i = 0; i < 6; i++) {
    const inst = await startConsole(opts);
    if (!BAD_PORTS.has(inst.port)) return inst;
    await inst.close();
  }
  throw new Error('连续 6 次都分配到 fetch 拒发的端口，换台机器再试');
}

// 桩网关：控制台的任何一次探测都得到「节点不在」，不会真的连 192.168.x.x。
const stubGateway = {
  url: 'http://stub.invalid:0',
  health: async () => ({ ok: false, error: 'stub: no node' }),
  listWorkers: async () => ({ workers: [] }),
  listTasks: async () => ({ tasks: [] }),
  getLogs: async () => ({ events: [] }),
  listArtifacts: async () => ({ artifacts: [] }),
  getArtifact: async () => ({ content: '' }),
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-test-'));
const plansDir = path.join(root, 'plans');
const stateDir = path.join(root, 'state');
const artifactDir = path.join(root, 'artifacts');
fs.mkdirSync(plansDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(path.join(artifactDir, 'console-fixture', 'build'), { recursive: true });

const PLAN_ID = 'console-fixture';
fs.writeFileSync(path.join(plansDir, 'fixture.json'), JSON.stringify({
  plan_id: PLAN_ID,
  max_concurrency: 2,
  tasks: [
    { task_id: 'build', prompt: 'echo build', runtime: 'shell', cwd: '.' },
    { task_id: 'verify', prompt: 'echo verify', runtime: 'shell', cwd: '.', depends_on: ['build'] },
  ],
}, null, 2));

// 负样本：环。控制台必须把它列进 invalid，而不是静默丢掉或直接崩。
fs.writeFileSync(path.join(plansDir, 'cycle.json'), JSON.stringify({
  plan_id: 'console-cycle',
  tasks: [
    { task_id: 'a', prompt: 'echo a', runtime: 'shell', cwd: '.', depends_on: ['b'] },
    { task_id: 'b', prompt: 'echo b', runtime: 'shell', cwd: '.', depends_on: ['a'] },
  ],
}, null, 2));

const now = Date.now();
fs.writeFileSync(path.join(stateDir, PLAN_ID + '.json'), JSON.stringify({
  plan_id: PLAN_ID,
  tasks: {
    build: { status: 'completed', attempts: 1, started_at: now - 2000, finished_at: now - 1000, executor: 'local_shell' },
    verify: { status: 'running', attempts: 1, started_at: now - 500, executor: 'local_shell' },
  },
}, null, 2));

const OUT = path.join(artifactDir, PLAN_ID, 'build', 'out.txt');
fs.writeFileSync(OUT, 'hello from build\n');

const app = await startUsable({
  host: '127.0.0.1',
  port: 0, // 临时端口：CI 上 8790 可能被占，也不该跟开发中的控制台抢
  plansDir,
  stateDir,
  artifactDir,
  gateway: stubGateway,
  log: quiet(),
  watch: false,
  connectEvents: false,
  allowRun: false,
});
const base = 'http://127.0.0.1:' + app.port;

const get = async (p) => {
  const r = await fetch(base + p);
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 静态文件/SSE 不是 JSON */
  }
  return { status: r.status, headers: r.headers, text, json };
};

try {
  await okAsync('静态首页：200 + text/html', async () => {
    const r = await get('/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/html/);
    assert.match(r.text, /console/i);
    assert.equal(r.headers.get('cache-control'), 'no-store', '没有构建步骤，缓存只会让人以为改错了');
  });

  await okAsync('前端脚本可执行（不是被 JSON 包起来的字符串）', async () => {
    const r = await get('/static/app.js');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /javascript/);
    assert.match(r.text, /EventSource/);
  });

  await okAsync('静态目录不允许穿越', async () => {
    const r = await get('/static/..%2fserver.mjs');
    assert.notEqual(r.status, 200);
    assert.doesNotMatch(r.text, /createConsole/);
  });

  await okAsync('/api/meta：协议版本 + 计划计数 + allow_run', async () => {
    const r = await get('/api/meta');
    assert.equal(r.status, 200);
    assert.equal(r.json.name, 'agent-platform console');
    assert.ok(r.json.protocol, '协议版本必须透出，前端据此判断能否对接');
    assert.equal(r.json.plan_count, 1);
    assert.equal(r.json.invalid_count, 1, '负样本要被计数，不能静默丢弃');
    assert.equal(r.json.allow_run, false);
  });

  await okAsync('/api/plans：列出有效计划与无效计划', async () => {
    const r = await get('/api/plans');
    assert.equal(r.status, 200);
    assert.equal(r.json.plans.length, 1);
    assert.equal(r.json.plans[0].id, PLAN_ID);
    assert.equal(r.json.plans[0].has_state, true);
    assert.equal(r.json.invalid.length, 1);
    assert.equal(r.json.invalid[0].id, 'console-cycle');
    assert.ok(Array.isArray(r.json.invalid[0].errors) && r.json.invalid[0].errors.length);
  });

  await okAsync('/api/plan/:id：行状态、进度、台账、读数一次取全', async () => {
    const r = await get('/api/plan/' + PLAN_ID);
    assert.equal(r.status, 200);
    assert.equal(r.json.tasks.length, 2);
    assert.equal(r.json.progress.total, 2);
    assert.equal(r.json.progress.done, 1);
    assert.equal(r.json.ledger.exists, true);
    const verify = r.json.tasks.find((t) => t.id === 'verify');
    assert.equal(verify.status, 'running');
    assert.ok(verify.elapsed_ms > 0, '运行中的任务要有实时耗时给前端画');
    assert.equal(r.json.critical_path.chain[0], 'build');
  });

  await okAsync('未知计划：404（不是 200 空对象）', async () => {
    const r = await get('/api/plan/nope-nope');
    assert.equal(r.status, 404);
  });

  await okAsync('/api/plan/:id/artifacts：列出已拉取的产物', async () => {
    const r = await get('/api/plan/' + PLAN_ID + '/artifacts');
    assert.equal(r.status, 200);
    assert.equal(r.json.files.length, 1);
    // rel 是相对任务目录的：盘上是 <root>/<task_id>/<rel>，否则两个任务同名的 out.txt 会打架。
    assert.equal(r.json.files[0].task_id, 'build');
    assert.equal(r.json.files[0].rel, 'out.txt');
  });

  await okAsync('产物内容可读，且越界路径被拒', async () => {
    const good = await get('/api/plan/' + PLAN_ID + '/artifact?path=' + encodeURIComponent('build/out.txt'));
    assert.equal(good.status, 200);
    assert.match(good.text, /hello from build/);

    const bad = await get('/api/plan/' + PLAN_ID + '/artifact?path=' + encodeURIComponent('../../../package.json'));
    assert.equal(bad.status, 400, '越界必须是 400 bad_path，不能把宿主的 package.json 吐出去');
    assert.equal(bad.json.error, 'bad_path');
  });

  await okAsync('allow_run=false 时运行入口返回 403', async () => {
    const r = await fetch(base + '/api/plan/' + PLAN_ID + '/run', { method: 'POST' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, 'run_disabled');
  });

  await okAsync('未设 token 时不要求鉴权（回环默认）', async () => {
    const r = await get('/api/meta');
    assert.equal(r.status, 200);
  });

  await okAsync('/api/stream：先回 hello 帧，再保持连接', async () => {
    const ac = new AbortController();
    const r = await fetch(base + '/api/stream?since=0', { signal: ac.signal });
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    const chunk = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('SSE 首帧超时')), 3000)),
    ]);
    const text = Buffer.from(chunk.value || []).toString('utf8');
    // 帧名由 core/sse.mjs 决定（stream.open + hello 载荷），这里不重复它的常量：
    // 只断言「首帧 + 控制台身份 + 协议版本」这三件前端真正依赖的事。
    assert.match(text, /^event: stream\.open/m);
    assert.match(text, /"server":"console"/);
    assert.match(text, /"protocol":"[0-9.]+"/);
    // 先 cancel 再 abort：不取消的话这条流会一直挂着，close() 得等到超时。
    await reader.cancel().catch(() => {});
    ac.abort();
  });
} finally {
  await app.close();
}

// 「绑定地址」这条策略必须压过调用方传进来的 allowRun：
// 绑到 0.0.0.0 时若还允许 POST /run，同一个局域网里任何人都能替你在节点上跑命令。
// （踩过：CLI 把 --no-run 翻译成 allowRun:true 传进来，绕过了 isLoopback。）
// 只断言开关本身，不真的触发运行 —— 真跑会 spawn 一个编排器，越出这个测试的范围。
for (const [label, bindHost, wantsRun] of [
  ['绑 0.0.0.0：即使调用方要求开，运行入口也只读', '0.0.0.0', true],
  ['绑 127.0.0.1：运行入口开放', '127.0.0.1', true],
]) {
  const app = await startUsable({
    host: bindHost,
    port: 0,
    plansDir,
    stateDir,
    artifactDir,
    gateway: stubGateway,
    log: quiet(),
    watch: false,
    connectEvents: false,
    allowRun: wantsRun,
    token: '',
  });
  const base = 'http://127.0.0.1:' + app.port;
  try {
    await okAsync(label, async () => {
      const meta = await fetch(base + '/api/meta').then((r) => r.json());
      const loopback = bindHost === '127.0.0.1';
      assert.equal(meta.allow_run, loopback, 'allow_run 必须跟着监听地址走');
      if (!loopback) {
        const r = await fetch(base + '/api/plan/' + PLAN_ID + '/run', { method: 'POST' });
        assert.equal(r.status, 403);
        assert.match(String((await r.json()).error || ''), /allow_run|disabled|只读/);
      }
    });
  } finally {
    await app.close();
  }
}

// 端口被占：CLI 必须说清被谁占了，而不是甩一个 EADDRINUSE 栈。
// 这一段真的 spawn 子进程 —— 因为要验的正是 CLI 入口，不是 startConsole 的返回值。
await okAsync('端口被占时 CLI 报出占用者并退出 1', async () => {
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  // 先占住，再让 CLI 去绑同一个端口
  const holder = net.createServer();
  await new Promise((r) => holder.listen(port, '127.0.0.1', r));
  try {
    const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
    const child = spawn(process.execPath, [serverPath, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 1);
    assert.match(err, /已被占用/);
    assert.match(err, /ap console --port/);
  } finally {
    holder.close();
  }
});

// 鉴权是另一个实例的事：CONSOLE_TOKEN 一旦设了，所有 /api/* 都关门。
const guarded = await startUsable({
  host: '127.0.0.1',
  port: 0,
  plansDir,
  stateDir,
  artifactDir,
  gateway: stubGateway,
  log: quiet(),
  watch: false,
  connectEvents: false,
  allowRun: false,
  token: 's3cret',
});
const gbase = 'http://127.0.0.1:' + guarded.port;
try {
  await okAsync('设了 token：无凭据 401，带凭据 200', async () => {
    const no = await fetch(gbase + '/api/meta');
    assert.equal(no.status, 401);
    const hdr = await fetch(gbase + '/api/meta', { headers: { 'x-console-token': 's3cret' } });
    assert.equal(hdr.status, 200);
    const q = await fetch(gbase + '/api/meta?token=s3cret');
    assert.equal(q.status, 200);
  });

  await okAsync('静态文件不受 token 影响（否则页面本身打不开）', async () => {
    const r = await fetch(gbase + '/');
    assert.equal(r.status, 200);
  });
} finally {
  await guarded.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log('console: ' + pass + ' assertions hold');
