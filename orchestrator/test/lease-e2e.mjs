#!/usr/bin/env node
/**
 * 失联判定的端到端回归：控制面在真实编排循环里怎么看待一个「联系得上但心跳停了」的节点。
 *
 *   node orchestrator/test/lease-e2e.mjs
 *
 * 单测（test/lease.mjs）钉住的是纯函数；这里钉的是它被接进循环之后的行为：
 * 状态真的写进了台账、日志真的说了原因、联系恢复后真的退回 running、
 * 而且从头到尾没有重试（重试等于把同一份副作用再放一遍）。
 *
 * 用一个可控的假节点，所以不需要 Mac、不需要网络，CI 能跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(HERE));
const node = process.execPath;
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lease-e2e-'));

/**
 * 假节点：心跳年龄由 phase 决定。
 *   phase 0 —— 心跳新鲜，任务在跑
 *   phase 1 —— 联系得上，但心跳停在 60s 前（worker 卡住）
 *   phase 2 —— 心跳恢复并完成
 */
let phase = 0;
let submitCount = 0;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, body) => {
    const buf = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
    res.end(buf);
  };
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};

  if (url.pathname === '/health') return send(200, { ok: true, node_id: 'stub', workers: 1 });
  if (url.pathname === '/submit_task') {
    submitCount += 1;
    return send(200, { task_id: body.task_id || 'stub-task', status: 'queued', attempt: body.attempt || 1, lease_token: 'lease-stub-1' });
  }
  if (url.pathname === '/get_task') {
    const beatAgeMs = phase === 1 ? 60000 : 0;
    const status = phase === 2 ? 'completed' : 'running';
    return send(200, {
      task_id: url.searchParams.get('task_id'),
      status,
      attempt: 1,
      runtime: 'shell',
      lease_token: 'lease-stub-1',
      heartbeat_at: (Date.now() - beatAgeMs) / 1000,
      result_text: status === 'completed' ? 'E2E_OK' : null,
      finished_at: status === 'completed' ? Date.now() / 1000 : null,
    });
  }
  // 与真实节点一致：结论字段叫 text（不是 result_text —— 那个是库里的列名）。
  if (url.pathname === '/get_result') {
    const done = phase === 2;
    return send(200, {
      task_id: url.searchParams.get('task_id'),
      status: done ? 'completed' : 'running',
      text: done ? 'E2E_OK' : null,
      error: null,
      duration_ms: 1000,
    });
  }
  if (url.pathname === '/list_artifacts') return send(200, { artifacts: [] });
  if (url.pathname === '/get_logs') return send(200, { events: [] });
  if (url.pathname === '/list_workers') return send(200, { count: 1, workers: [] });
  send(404, { error: 'not_found', path: url.pathname });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const planPath = path.join(dir, 'plan.json');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    plan_id: 'lease-e2e',
    max_concurrency: 1,
    max_runtime_s: 60,
    tasks: [{ id: 'job', runtime: 'shell', prompt: 'echo E2E_OK', expect: 'E2E_OK', timeout_s: 30 }],
  }),
);

// 失联阈值调小到 1.5s，否则一条测试要等 45 秒。阈值只是判定参数，语义不变。
const child = spawn(node, [path.join(HERE, '..', 'orchestrator.mjs'), 'run', planPath], {
  cwd: ROOT,
  env: Object.assign({}, process.env, {
    GW_URL: 'http://127.0.0.1:' + port,
    ORCHESTRATOR_EVENTS: 'off',
    ORCHESTRATOR_POLL_MS: '120',
    ORCHESTRATOR_SUSPECT_AFTER_MS: '1500',
    // core/paths.mjs 只认这一个变量：数据根 = $DSH_AGENT_HOME，台账在它下面的 state/。
    DSH_AGENT_HOME: path.join(dir, 'runtime'),
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let out = '';
child.stdout.on('data', (c) => (out += c));
child.stderr.on('data', (c) => (out += c));

// 让循环先跑起来、拿到一次正常心跳，再让心跳停掉。
setTimeout(() => {
  phase = 1;
}, 700);
// 心跳停了之后，再让它恢复并完成 —— 检查「恢复」不会把任务重跑一遍。
setTimeout(() => {
  phase = 2;
}, 4500);

const code = await new Promise((r) => child.on('exit', r));
server.close();

const ledgerPath = path.join(dir, 'runtime', 'state', 'lease-e2e.json');
const ledger = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : null;

if (process.env.DEBUG_OUT) console.log('--- child output ---\n' + out);

try {
  ok('控制面把心跳停了认成 suspect(lease_stalled)，并写清原因', () => {
    assert.match(out, /suspect job — suspect\(lease_stalled\)/, '日志里没有 lease_stalled 的判定:\n' + out);
    assert.match(out, /not a failure, no retry unless the plan opts in/);
    // 「什么时候动手」也必须写出来，否则失联就变成没有输出的黄条。
    assert.match(out, /escalate after \d{4}-/);
  });

  ok('恢复后 suspect_since 被清空，不留一个「永远在失联」的假状态', () => {
    assert.ok(ledger, '台账文件不存在: ' + ledgerPath);
    const t = ledger.tasks.job;
    assert.equal(t.status, 'completed', '最终应该完成，实际 ' + t.status);
    // 写进去的那一刻由 orchestrator/test/lease.mjs 的「落盘重载后 suspect 字段仍在」钉住；
    // 这里钉的是清空 —— 只写不清，界面会一直显示失联。
    assert.equal(t.suspect_since, null, 'suspect_since 没被清掉: ' + t.suspect_since);
  });

  ok('失联时长被记进日志（人要知道「不知道多久了」到底是多久）', () => {
    assert.match(out, /recovered job — contact restored after \d+s suspect/);
  });

  ok('联系恢复后回到 running 并继续等，而不是放弃', () => {
    assert.match(out, /recovered job — contact restored after/, '没有恢复记录:\n' + out);
  });

  ok('全程只提交一次：失联不等于重试（重试 = 副作用翻倍）', () => {
    assert.equal(submitCount, 1, '提交了 ' + submitCount + ' 次');
    assert.equal(ledger.tasks.job.attempts, 1, 'attempt 被失联判定了: ' + ledger.tasks.job.attempts);
  });

  ok('最终完成且验收通过', () => {
    assert.equal(ledger.tasks.job.status, 'completed');
    assert.match(String(ledger.tasks.job.validation || out), /E2E_OK/);
    assert.equal(code === 0 || code === null || code === undefined, true);
  });

  console.log('');
  console.log('lease-e2e: ' + pass + ' assertions hold');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

