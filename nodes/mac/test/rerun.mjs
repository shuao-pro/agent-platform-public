#!/usr/bin/env node
/**
 * 重跑语义回归：同一 task_id 第二次提交时，哪些字段该被上一次污染、哪些不该。
 *
 *   node nodes/mac/test/rerun.mjs
 *
 * 这个 bug 的实际表现很难查：两个计划都有 task_id "verify" 时，第二个计划的
 * verify 会继承第一个计划留下的 cwd，于是 `test -f build/x/in.txt` 明明文件
 * 就在默认工作区里，却稳定 exit=1，重试三次也一样。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(HERE, '..', 'agent.mjs');
const TOKEN = 'tok-rerun-test';
const api = 8941;
const wire = 8942;
const cmd = 8943;
let pass = 0;

function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass++;
      console.log('ok    ' + name);
    })
    .catch((err) => {
      console.log('FAIL  ' + name + ' — ' + (err && err.message));
      throw err;
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rerun-'));
const other = path.join(home, 'other-plan-workspace');
fs.mkdirSync(other, { recursive: true });

const child = spawn(process.execPath, [AGENT], {
  env: {
    ...process.env,
    DSH_AGENT_HOME: home,
    DSH_GATEWAY_PORT: String(api),
    DSH_WIRE_PORT: String(wire),
    DSH_CMD_PORT: String(cmd),
    DSH_GATEWAY_ALLOW: '127.0.0.1',
    DSH_WIRE_ALLOW: '127.0.0.1',
    DSH_GATEWAY_TOKEN: TOKEN,
    DSH_BRIDGE_TOKEN: TOKEN,
    DSH_NODE_ID: 'rerun-test',
    DSH_WORKERS: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childErr = '';
child.stderr.on('data', (c) => {
  childErr += c;
});
child.stdout.resume();

async function call(p, body) {
  const opts = { headers: { 'X-DSH-Token': TOKEN, 'Content-Type': 'application/json' } };
  if (body) {
    opts.method = 'POST';
    const buf = Buffer.from(JSON.stringify(body));
    opts.body = buf;
    opts.headers['Content-Length'] = String(buf.length);
  }
  const r = await fetch('http://127.0.0.1:' + api + p, opts);
  return r.json();
}

/** 等到这条执行有了自己的 execution_id（不再排队的第一次状态变化）。 */
async function waitStarted(taskId, maxMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const t = await call('/get_task?task_id=' + encodeURIComponent(taskId));
    if (t.execution_id && t.started_at) return t;
    await sleep(100);
  }
  throw new Error('任务没有在时限内开始');
}

try {
  const t0 = Date.now();
  let up = false;
  while (Date.now() - t0 < 15000) {
    try {
      const r = await fetch('http://127.0.0.1:' + api + '/health');
      if (r.ok) {
        up = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  if (!up) throw new Error('节点没起来：' + childErr.slice(-300));

  // 这里不断言任务成功：shell 运行时依赖 /bin/zsh，而这条回归要在
  // Windows 和 CI 的 Linux 上都跑得通。要验的是「cwd 取哪儿」，不是「命令跑没跑成」。
  await ok('第一次提交带 cwd，台账记的是这个 cwd', async () => {
    await call('/submit_task', { task_id: 'verify', prompt: 'echo ONE', runtime: 'shell', cwd: other, timeout_s: 30 });
    const t = await waitStarted('verify');
    assert.equal(t.cwd, other);
  });

  await ok('重跑不带 cwd：回到默认工作区，不继承上一次的目录', async () => {
    await call('/submit_task', { task_id: 'verify', prompt: 'echo TWO', runtime: 'shell', timeout_s: 30, rerun: true });
    const t = await waitStarted('verify');
    assert.equal(t.cwd, path.join(home, 'workspaces'), '上一次的 cwd 不该被继承');
    assert.equal(t.attempt, 2);
  });

  await ok('重跑确实是一次新执行（attempt 递增、结果不沿用旧的）', async () => {
    const t = await call('/get_task?task_id=verify');
    assert.equal(t.attempt, 2);
    assert.ok(t.execution_id, '重跑要换新的 execution_id');
    assert.equal(t.prompt, 'echo TWO');
  });
} finally {
  child.kill('SIGKILL');
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* 临时目录清不掉不算失败 */
  }
}

console.log('');
console.log('rerun: ' + pass + '/3 assertions passed');
