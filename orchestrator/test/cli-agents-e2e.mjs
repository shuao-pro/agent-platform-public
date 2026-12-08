#!/usr/bin/env node
/**
 * CLI agent 的端到端回归：一个 cli:<name> 任务在真实编排循环里被真的执行了。
 *
 *   node orchestrator/test/cli-agents-e2e.mjs
 *
 * 不用真的 codex / claude（CI 上没有、每次要花钱、答案不固定），而是声明一个
 * 「假 CLI」：它只是把 stdin 原样打回 stdout。这样钉住的正是适配层自己的责任——
 * 找得到可执行文件、argv 拼对、stdin 送达、输出解析、状态落进台账——
 * 而不是某个第三方 CLI 今天心情如何。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-e2e-'));

function writePlan(name, plan) {
  const file = path.join(dir, name + '.json');
  fs.writeFileSync(file, JSON.stringify(plan, null, 2));
  return file;
}

function run(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(node, [path.join(HERE, '..', 'orchestrator.mjs'), ...argv], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        ORCHESTRATOR_EVENTS: 'off',
        ORCHESTRATOR_POLL_MS: '120',
        DSH_AGENT_HOME: path.join(dir, 'runtime'),
        ...env,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

const registryFile = path.join(dir, 'cli-agents.json');
fs.writeFileSync(registryFile, JSON.stringify({
  version: 1,
  agents: {
    fake: {
      bin: [node],
      args: ['-e', 'process.stdin.pipe(process.stdout)'],
      prompt: 'stdin',
      output: { kind: 'text' },
      timeout_s: 60,
    },
  },
}, null, 2));

try {
  // ---- 一条 cli: 任务真的跑完 ----
  const planPath = writePlan('cli-e2e', {
    plan_id: 'cli-e2e',
    tasks: [{
      task_id: 'say',
      prompt: 'CLI_E2E_OK',
      runtime: 'cli:fake',
      expect: 'CLI_E2E_OK',
      timeout_s: 30,
    }],
  });

  const r1 = await run(['run', planPath], { AP_CLI_AGENTS_FILE: registryFile });
  const ledgerPath = path.join(dir, 'runtime', 'state', 'cli-e2e.json');
  const ledger = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : null;
  if (process.env.DEBUG_OUT) console.log('--- run output ---\n' + r1.out);

  ok('cli:<name> 任务被真实执行并完成（不是报 unknown runtime）', () => {
    assert.ok(ledger, '台账不存在: ' + ledgerPath);
    assert.equal(ledger.tasks.say.status, 'completed', '实际 ' + ledger.tasks.say.status + ' / ' + ledger.tasks.say.error);
    assert.match(String(ledger.tasks.say.result || r1.out), /CLI_E2E_OK/);
  });

  ok('执行落点留在本机，日志说清用了哪个适配器', () => {
    assert.equal(ledger.tasks.say.executor, 'windows');
    assert.match(r1.out, /dispatch say -> LOCAL \(cli:fake/);
  });

  ok('CLI agent 不冒充 dsh 会话：台账里没有 agent，也不编一个 profile 出来', () => {
    // 「谁去跑」有两种：dsh 会话（agent + profile）与 CLI 适配器（runtime 本身就是 agent）。
    // 后者如果也记一个 profile，observe 会显示成「跑过 ACP」，那是假的。
    assert.match(r1.out, /say\s+completed\s+agent=-/);
    assert.doesNotMatch(r1.out, /agent say -> /);
    assert.equal(ledger.tasks.say.agent_profile || null, null);
  });

  ok('计划整体 SUCCEEDED，退出码 0', () => {
    assert.match(r1.out, /PLAN cli-e2e SUCCEEDED/);
    assert.equal(r1.code, 0);
  });

  // ---- 写错名字：在「计划能不能跑」这一步被拒，而不是派发时才炸 ----
  const badPath = writePlan('cli-unknown', {
    plan_id: 'cli-unknown',
    tasks: [{ task_id: 'say', prompt: 'x', runtime: 'cli:ghost' }],
  });
  const r2 = await run(['run', badPath], { AP_CLI_AGENTS_FILE: registryFile });
  ok('未声明的 cli agent：开跑前被拒，报出已声明了谁', () => {
    assert.notEqual(r2.code, 0);
    assert.match(r2.out, /unknown cli agent "ghost"/);
    assert.match(r2.out, /declared: fake/);
    assert.doesNotMatch(r2.out, /PLAN cli-unknown SUCCEEDED/);
  });

  // ---- 适配器自己失败时，任务失败，计划 FAILED ----
  const brokenFile = path.join(dir, 'broken.json');
  fs.writeFileSync(brokenFile, JSON.stringify({
    version: 1,
    agents: {
      broken: {
        bin: [node],
        args: ['-e', 'console.error("nope"); process.exit(7)'],
        prompt: 'stdin',
        output: { kind: 'text' },
        timeout_s: 30,
      },
    },
  }, null, 2));
  const brokenPlan = writePlan('cli-broken', {
    plan_id: 'cli-broken',
    tasks: [{ task_id: 'say', prompt: 'x', runtime: 'cli:broken', timeout_s: 30, max_attempts: 1 }],
  });
  const r3 = await run(['run', brokenPlan], { AP_CLI_AGENTS_FILE: brokenFile });
  const brokenLedger = JSON.parse(fs.readFileSync(path.join(dir, 'runtime', 'state', 'cli-broken.json'), 'utf8'));
  ok('CLI 自己失败：任务 failed 且留住退出码，计划 FAILED', () => {
    assert.equal(brokenLedger.tasks.say.status, 'failed');
    assert.match(String(brokenLedger.tasks.say.error), /exit=7/);
    assert.match(r3.out, /PLAN cli-broken FAILED/);
    assert.equal(r3.code, 1);
  });

  console.log('');
  console.log('cli-agents-e2e: ' + pass + ' assertions hold');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
