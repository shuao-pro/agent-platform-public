#!/usr/bin/env node
/**
 * 失联自动策略的端到端回归：控制面在真实编排循环里怎么把一个失联任务收尾。
 *
 *   node orchestrator/test/suspect-policy-e2e.mjs
 *
 * 单测（test/lease.mjs）钉的是决定本身；这里钉的是决定被执行之后世界长什么样：
 * 台账状态、重排次数、取消请求、日志措辞、以及计划最终是 SUCCEEDED 还是 FAILED。
 *
 * 四个场景，各起一个可控的假节点：
 *   forget  —— 节点答 404 task_not_found：立刻重排，第二次跑完
 *   stuck   —— 节点一直 500、取消成功：记 cancelled（状态变回已知）
 *   orphan  —— 连取消都失败：记 orphaned（不知道，不冒充 failed）
 *   already —— 节点说「早就结束了」：把结果取回来走正常验收，不猜
 *
 * 全部不需要 Mac、不需要网络，CI 能跑。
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

/**
 * 起一个假节点 + 跑一次编排器。
 * mode 决定节点怎么回答；返回 {out, code, ledger, submits, cancels}。
 */
async function scenario(name, mode, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sp-' + name + '-'));
  const stats = { submits: 0, cancels: 0 };
  const polls = new Map(); // task_id -> get_task 次数

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body) => {
      const buf = Buffer.from(JSON.stringify(body));
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
      res.end(buf);
    };
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const tid = url.searchParams.get('task_id') || body.task_id;

    if (url.pathname === '/health') return send(200, { ok: true, node_id: 'stub', workers: 1 });
    if (url.pathname === '/list_workers') return send(200, { count: 1, workers: [] });
    if (url.pathname === '/submit_task') {
      stats.submits += 1;
      return send(200, { task_id: tid, status: 'queued', attempt: body.attempt || 1, lease_token: 'lease-' + stats.submits });
    }
    if (url.pathname === '/cancel_task') {
      stats.cancels += 1;
      if (mode === 'stuck') return send(200, { task_id: tid, status: 'cancelled' });
      if (mode === 'already') return send(200, { task_id: tid, note: 'already_terminal', status: 'completed' });
      // orphan：连取消都做不到
      return send(500, { error: 'cancel_failed' });
    }
    if (url.pathname === '/get_task') {
      const n = (polls.get(tid) || 0) + 1;
      polls.set(tid, n);
      if (mode === 'forget') {
        // 第一次提交的任务永远是「节点没有这条」；重排之后的第二次正常跑完。
        // 不能按轮询次数判：重排会换一个 gateway_task_id，计数会从 1 重来。
        if (stats.submits <= 1) return send(404, { error: 'task_not_found', task_id: tid });
        return send(200, {
          task_id: tid, status: 'completed', attempt: 2, runtime: 'shell',
          heartbeat_at: Date.now() / 1000, finished_at: Date.now() / 1000,
          result_text: 'POLICY_OK',
        });
      }
      // 其余三个场景：节点活着但拿不出这一行（500）。它答了话，只是答的是「出错」。
      return send(500, { error: 'internal' });
    }
    if (url.pathname === '/get_result') {
      const done = mode === 'already' || (mode === 'forget' && stats.submits > 1);
      return send(200, {
        task_id: tid,
        status: done ? 'completed' : 'running',
        text: done ? 'POLICY_OK' : null,
        error: null,
        duration_ms: 1000,
      });
    }
    if (url.pathname === '/list_artifacts') return send(200, { artifacts: [] });
    if (url.pathname === '/get_logs') return send(200, { events: [] });
    send(404, { error: 'not_found', path: url.pathname });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    plan_id: name,
    max_concurrency: 1,
    max_runtime_s: 40,
    tasks: [{ id: 'job', runtime: 'shell', prompt: 'echo POLICY_OK', timeout_s: 1, expect: 'POLICY_OK' }],
  }));

  const env = Object.assign({}, process.env, {
    GW_URL: 'http://127.0.0.1:' + port,
    ORCHESTRATOR_EVENTS: 'off',
    ORCHESTRATOR_POLL_MS: '100',
    // 把这些数字压到秒级：语义不变，只是把「等五分钟」变成「等一秒」。
    ORCHESTRATOR_SUSPECT_AFTER_MS: '700',
    ORCHESTRATOR_SUSPECT_GRACE_MS: '0',
    ORCHESTRATOR_SUSPECT_MIN_MS: '300',
    ORCHESTRATOR_RECLAIM_RETRY_MS: '150',
    ORCHESTRATOR_MAX_RECLAIM: '2',
    DSH_AGENT_HOME: path.join(dir, 'runtime'),
  }, opts.env || {});

  const child = spawn(node, [path.join(HERE, '..', 'orchestrator.mjs'), 'run', planPath], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const timer = setTimeout(() => child.kill(), 30000);
  const code = await new Promise((r) => child.on('exit', r));
  clearTimeout(timer);
  server.close();

  const ledgerPath = path.join(dir, 'runtime', 'state', name + '.json');
  const ledger = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : null;
  if (process.env.DEBUG_OUT) console.log('--- ' + name + ' ---\n' + out);
  return { out, code, ledger, submits: stats.submits, cancels: stats.cancels, dir };
}

const results = [];
try {
  /* ---------------------------------------------------------------- forget */
  {
    const r = await scenario('sp-forget', 'forget');
    results.push(r);
    ok('forget：节点答 404 就立刻重排，不等「联系不上」计时器攒够', () => {
      assert.match(r.out, /suspect-policy job -> requeue \(node_forgot_task\)/, '没有重排记录:\n' + r.out);
      assert.equal(r.submits, 2, '提交了 ' + r.submits + ' 次（应为 2 次：原任务 + 重排）');
    });
    ok('forget：重排后跑完，台账是 completed 而不是 suspect', () => {
      assert.ok(r.ledger, '台账不存在');
      assert.equal(r.ledger.tasks.job.status, 'completed');
      assert.equal(r.ledger.tasks.job.attempts, 2);
      assert.match(String(r.ledger.tasks.job.validation || ''), /POLICY_OK/);
    });
    ok('forget：升级流水落进台账（谁说、做了什么、为什么）', () => {
      const flow = r.ledger.tasks.job.suspect_policy;
      assert.ok(Array.isArray(flow) && flow.length > 0, '没有 suspect_policy 流水');
      assert.equal(flow[0].action, 'requeue');
      assert.equal(flow[0].reason, 'node_forgot_task');
    });
    ok('forget：计划最终 SUCCEEDED', () => {
      assert.match(r.out, /PLAN sp-forget SUCCEEDED/);
      assert.equal(r.code, 0, '退出码 ' + r.code);
    });
  }

  /* ----------------------------------------------------------------- stuck */
  {
    const r = await scenario('sp-stuck', 'stuck');
    results.push(r);
    ok('stuck：预算用完后请节点取消，而不是一直等', () => {
      assert.match(r.out, /suspect-policy job -> cancelled \(budget_exhausted\)/, '没有取消记录:\n' + r.out);
      assert.equal(r.cancels, 1, '取消请求 ' + r.cancels + ' 次');
    });
    ok('stuck：取消成功之后状态是已知的：cancelled，不是 failed', () => {
      assert.equal(r.ledger.tasks.job.status, 'cancelled');
      assert.match(String(r.ledger.tasks.job.error || ''), /suspect_reclaimed/);
    });
    ok('stuck：不等预算之前不许动手（先 wait 再 reclaim，顺序在日志里）', () => {
      const i = r.out.indexOf('suspect-policy job -> wait');
      assert.ok(i >= 0, '没有 wait 记录:\n' + r.out);
      assert.ok(i < r.out.indexOf('suspect-policy job -> cancelled'), 'wait 必须早于取消');
    });
    ok('stuck：计划 FAILED —— 没跑完就是没跑完，不能因为「我们主动停了」算通过', () => {
      assert.match(r.out, /PLAN sp-stuck FAILED/);
      assert.equal(r.code, 1, '退出码 ' + r.code);
    });
  }

  /* ---------------------------------------------------------------- orphan */
  {
    const r = await scenario('sp-orphan', 'orphan');
    results.push(r);
    ok('orphan：取消也要不回来时，照实记 orphaned', () => {
      assert.match(r.out, /suspect-policy job -> orphaned/, '没有 orphaned 记录:\n' + r.out);
      assert.equal(r.ledger.tasks.job.status, 'orphaned');
    });
    ok('orphan：绝不写 failed（failed 声称我们知道了结果）', () => {
      assert.notEqual(r.ledger.tasks.job.status, 'failed');
      assert.match(String(r.ledger.tasks.job.error || ''), /^orphaned: /);
    });
    ok('orphan：重试次数有上限，不会永远打网关', () => {
      assert.equal(r.cancels, 2, '取消尝试 ' + r.cancels + ' 次（MAX_RECLAIM=2）');
    });
    ok('orphan：计划 FAILED 且退出码非 0', () => {
      assert.match(r.out, /PLAN sp-orphan FAILED/);
      assert.equal(r.code, 1);
    });
  }

  /* --------------------------------------------------------------- already */
  {
    const r = await scenario('sp-already', 'already');
    results.push(r);
    ok('already：节点说「早就结束了」时，把结果取回来走正常验收', () => {
      assert.match(r.out, /adopt terminal \(completed\)/, '没有 adopt 记录:\n' + r.out);
      assert.equal(r.ledger.tasks.job.status, 'completed');
      assert.match(String(r.ledger.tasks.job.validation || ''), /POLICY_OK/);
    });
    ok('already：不标 orphaned —— 它其实跑完了，只是我们没收到', () => {
      assert.notEqual(r.ledger.tasks.job.status, 'orphaned');
      assert.match(r.out, /PLAN sp-already SUCCEEDED/);
    });
  }

  console.log('');
  console.log('suspect-policy-e2e: ' + pass + ' assertions hold');
} catch (err) {
  console.error(String((err && err.stack) || err));
  process.exitCode = 1;
} finally {
  for (const r of results) fs.rmSync(r.dir, { recursive: true, force: true, maxRetries: 3 });
}
