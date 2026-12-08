#!/usr/bin/env node
/**
 * 「任务由谁来跑」的端到端回归：控制面选的 agent 真的落到了节点台账里。
 *
 *   node orchestrator/test/agents-e2e.mjs
 *
 * 两半：
 *   A. 控制面 → 假节点：submit body 里到底带没带 agent / agent_profile / agent_patch，
 *      台账有没有记下来，shell 任务是不是老老实实没有 agent。
 *   B. 真节点 → 422：profile 不存在必须在**入队前**拒掉（入队之后才失败的配置错
 *      会被当成可重试错误重放三次，日志只剩噪音）。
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
let pass = 0;
let total = 0;

async function ok(name, fn) {
  total += 1;
  try {
    await fn();
    pass++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + (err && err.message));
    throw err;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agents-e2e-'));

// ── A. 控制面 → 假节点 ─────────────────────────────────
const submissions = [];
const stub = http.createServer(async (req, res) => {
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
    submissions.push(body);
    return send(200, { task_id: body.task_id, status: 'queued', attempt: body.attempt || 1, lease_token: 'lease-agents' });
  }
  if (url.pathname === '/get_task') {
    return send(200, {
      task_id: url.searchParams.get('task_id'), status: 'completed', attempt: 1, runtime: 'dsh_next',
      lease_token: 'lease-agents', heartbeat_at: Date.now() / 1000, finished_at: Date.now() / 1000,
    });
  }
  if (url.pathname === '/get_result') {
    return send(200, { task_id: url.searchParams.get('task_id'), status: 'completed', text: 'E2E_OK', error: null, duration_ms: 10 });
  }
  if (url.pathname === '/list_artifacts') return send(200, { artifacts: [] });
  if (url.pathname === '/get_logs') return send(200, { events: [] });
  if (url.pathname === '/list_workers') return send(200, { count: 1, workers: [] });
  send(404, { error: 'not_found', path: url.pathname });
});

await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const stubPort = stub.address().port;

// 一个「评审」任务（命中 agents.json 的 review 规则）和一个 shell 任务。
// 前者必须带着只读 agent 的参数出发，后者必须什么都不带。
const planPath = path.join(dir, 'agents-plan.json');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    plan_id: 'agents-e2e',
    max_concurrency: 1,
    max_runtime_s: 60,
    tasks: [
      { task_id: 'review-this', prompt: '审查一下这段改动', runtime: 'dsh_next', affinity: 'mac', expect: 'E2E_OK', timeout_s: 30 },
      { task_id: 'local-echo', prompt: 'echo hi', runtime: 'shell', timeout_s: 30 },
    ],
  }),
);

const orch = spawn(process.execPath, [path.join(HERE, '..', 'orchestrator.mjs'), 'run', planPath], {
  cwd: ROOT,
  env: Object.assign({}, process.env, {
    GW_URL: 'http://127.0.0.1:' + stubPort,
    ORCHESTRATOR_EVENTS: 'off',
    ORCHESTRATOR_POLL_MS: '120',
    DSH_AGENT_HOME: path.join(dir, 'runtime'),
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
orch.stdout.on('data', (c) => (out += c));
orch.stderr.on('data', (c) => (out += c));
const orchCode = await new Promise((r) => orch.on('exit', r));
stub.close();
if (process.env.DEBUG_OUT) console.log('--- orchestrator ---\n' + out);

const ledgerPath = path.join(dir, 'runtime', 'state', 'agents-e2e.json');
const ledger = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : null;

try {
  await ok('控制面把「审查」任务派给 reviewer，并带上 profile 与 patch', () => {
    const sub = submissions.find((s) => s.task_id === 'review-this');
    assert.ok(sub, '没有提交 review-this');
    assert.equal(sub.agent, 'reviewer', 'body.agent 没带上（节点永远收不到「谁来跑」）');
    assert.equal(sub.agent_profile, 'acp');
    // 传的是相对仓库根的路径：绝对路径跨机器必然找不到文件。
    assert.equal(sub.agent_patch, 'deploy/profiles/review.yml', 'patch 应当相对下发: ' + sub.agent_patch);
  });

  await ok('shell 任务不带 agent：cmd.exe 没有「助手」可言', () => {
    const sub = submissions.find((s) => s.task_id === 'local-echo');
    assert.ok(sub, '没有提交 local-echo');
    assert.equal(sub.agent, undefined, 'shell 任务不该有 agent');
    assert.equal(sub.agent_profile, undefined);
  });

  await ok('台账记下了 agent / agent_profile / agent_reason，事后能答「谁跑的」', () => {
    assert.ok(ledger, '台账不存在: ' + ledgerPath);
    const r = ledger.tasks['review-this'];
    assert.equal(r.agent, 'reviewer');
    assert.equal(r.agent_profile, 'acp');
    assert.equal(r.agent_reason, 'rule review');
    const sh = ledger.tasks['local-echo'];
    assert.equal(sh.agent, null, 'shell 任务的 agent 应为 null: ' + sh.agent);
  });

  await ok('日志里说了选了谁、为什么', () => {
    assert.match(out, /agent review-this -> reviewer \(rule review\)/, '没有选谁/为什么的日志:\n' + out);
  });

  // ── B. 真节点：配置错在入队前拒掉 ─────────────────────
  // profile 是否存在，是去 $DSH_HOME/profiles/<名字> 看的。本机（有 DSH）天然存在 acp，
  // CI 的干净 runner 上却没有——于是「patch 不存在」那条会先撞上「profile 不存在」。
  // 造一个假 DSH_HOME，让这半边只验节点自己的判定，不依赖宿主机装没装 DSH。
  const fakeHome = path.join(dir, 'dsh-home');
  fs.mkdirSync(path.join(fakeHome, 'profiles', 'acp'), { recursive: true });
  const api = 8951;
  const node = spawn(process.execPath, [path.join(ROOT, 'nodes', 'mac', 'agent.mjs')], {
    env: Object.assign({}, process.env, {
      DSH_HOME: fakeHome,
      DSH_AGENT_HOME: path.join(dir, 'node-home'),
      DSH_GATEWAY_PORT: String(api),
      DSH_WIRE_PORT: String(api + 1),
      DSH_CMD_PORT: String(api + 2),
      DSH_GATEWAY_ALLOW: '127.0.0.1',
      DSH_WIRE_ALLOW: '127.0.0.1',
      DSH_GATEWAY_TOKEN: 'tok-agents',
      DSH_BRIDGE_TOKEN: 'tok-agents',
      DSH_NODE_ID: 'agents-test',
      // 0 个 worker：提交进来的任务会一直排队，正好用来验「入队前」的判定，
      // 又不会真的去起一个 dsh 会话（测试不该有真实副作用）。
      DSH_WORKERS: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let nodeErr = '';
  node.stderr.on('data', (c) => (nodeErr += c));
  node.stdout.resume();

  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i += 1) {
      try {
        const r = await fetch('http://127.0.0.1:' + api + '/health');
        if (r.ok) up = true;
      } catch {
        /* 还没起来 */
      }
      if (!up) await sleep(100);
    }
    assert.ok(up, '节点没起来: ' + nodeErr.slice(-300));

    const call = async (p, body) => {
      const opts = { headers: { 'X-DSH-Token': 'tok-agents', 'Content-Type': 'application/json' } };
      if (body) {
        opts.method = 'POST';
        const buf = Buffer.from(JSON.stringify(body));
        opts.body = buf;
        opts.headers['Content-Length'] = String(buf.length);
      }
      const r = await fetch('http://127.0.0.1:' + api + p, opts);
      return { status: r.status, body: await r.json() };
    };

    await ok('profile 不存在：422 agent_profile_missing，且没在台账里留半截任务', async () => {
      const r = await call('/submit_task', {
        task_id: 'bad-profile', prompt: 'x', runtime: 'dsh_next', timeout_s: 30, agent: 'ghost-agent', agent_profile: 'definitely-nope',
      });
      assert.equal(r.status, 422, JSON.stringify(r.body));
      assert.equal(r.body.error, 'agent_profile_missing');
      assert.equal(r.body.profile, 'definitely-nope');
      assert.ok(r.body.looked_in, '没说去哪个目录找 profile');
      const t = await call('/get_task?task_id=bad-profile');
      assert.equal(t.status, 404, '被拒的提交不该进台账: ' + JSON.stringify(t.body));
    });

    await ok('patch 不存在：422 agent_patch_missing', async () => {
      const r = await call('/submit_task', {
        task_id: 'bad-patch', prompt: 'x', runtime: 'dsh_next', timeout_s: 30, agent: 'coder', agent_profile: 'acp',
        agent_patch: path.join(dir, 'no-such-patch.yml'),
      });
      assert.equal(r.status, 422, JSON.stringify(r.body));
      assert.equal(r.body.error, 'agent_patch_missing');
    });

    await ok('正常提交：agent 三个字段进了节点台账', async () => {
      const r = await call('/submit_task', {
        task_id: 'good-agent', prompt: 'x', runtime: 'dsh_next', timeout_s: 30, agent: 'reviewer', agent_profile: 'acp',
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const t = await call('/get_task?task_id=good-agent');
      assert.equal(t.body.agent, 'reviewer');
      assert.equal(t.body.agent_profile, 'acp');
    });

    await ok('不写 agent 的提交照旧能用（默认 acp）', async () => {
      const r = await call('/submit_task', { task_id: 'plain', prompt: 'x', runtime: 'shell', timeout_s: 30 });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const t = await call('/get_task?task_id=plain');
      assert.equal(t.body.agent, null);
    });
  } finally {
    node.kill('SIGKILL');
  }
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* 清不掉不算失败 */
  }
}

console.log('');
console.log('agents-e2e: ' + pass + '/' + total + ' assertions passed');
if (orchCode !== 0) console.log('note: orchestrator 退出码 ' + orchCode + '（shell 任务在 Windows 上没有 zsh，属预期）');
