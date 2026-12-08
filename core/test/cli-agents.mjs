#!/usr/bin/env node
/**
 * CLI agent 适配层的回归：怎么起进程是数据，不是逻辑。
 *
 *   node core/test/cli-agents.mjs
 *
 * 钉三件事：
 *   1. 声明表写坏必须当场报错（占位符拼错、名字不合规、output 与解析方式对不上）；
 *   2. argv 展开的行为（optional 组整组消失、defaults 兜底、任务给的 model 优先）；
 *   3. 真起一个假 CLI（node -e）跑通 completed / timeout / 非零退出三条路径。
 * 不连网、不调真 codex / claude —— 真 CLI 的契约另有实测记录，回归里不该依赖它装没装。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildArgs, cliAgentName, cliRuntimeFor, cliRuntimeNames, compileAgents,
  isCliRuntime, loadCliAgents, parseOutput, resolveBin, runCliAgent,
} from '../cli-agents.mjs';
import { checkPlanDoc } from '../plan.mjs';
import { loadProtocol } from '../protocol.mjs';
import { PROTOCOL_DIR } from '../paths.mjs';

let pass = 0;
let total = 0;
function ok(name, fn) {
  total += 1;
  try {
    fn();
    pass++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + (err && err.message));
    throw err;
  }
}
async function okAsync(name, fn) {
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-cliagents-'));
const GOOD = {
  version: 1,
  agents: {
    fake: {
      bin: [process.execPath],
      args: ['-e', 'process.stdin.pipe(process.stdout)'],
      prompt: 'stdin',
      defaults: { mode: 'echo' },
      output: { kind: 'text' },
      timeout_s: 20,
    },
  },
};

try {
  // ---- 形状：runtime 名就是 agent 名，带前缀 ----
  ok('cli:<name> 是 runtime 的形状，不是内置枚举', () => {
    assert.equal(cliRuntimeFor('codex'), 'cli:codex');
    assert.equal(isCliRuntime('cli:codex'), true);
    assert.equal(isCliRuntime('dsh_next'), false);
    assert.equal(isCliRuntime(undefined), false);
    assert.equal(cliAgentName('cli:codex'), 'codex');
    assert.equal(cliAgentName('dsh_next'), null);
  });

  // ---- 声明表校验 ----
  ok('合法声明表编译出 runtime 名集合', () => {
    const reg = compileAgents(GOOD, 'good.json');
    assert.deepEqual([...cliRuntimeNames(reg)].sort(), ['fake']);
    assert.equal(reg.agents.fake.timeout_s, 20);
  });

  ok('占位符只能来自内置四个或 defaults 自己声明的键', () => {
    const reg = compileAgents({
      agents: {
        ag: { bin: ['x'], args: ['--mode', '{sandbox}'], defaults: { sandbox: 'read-only' }, output: { kind: 'text' } },
      },
    }, 'a.json');
    assert.deepEqual(buildArgs(reg.agents.ag, {}), ['--mode', 'read-only']);
    assert.throws(
      () => compileAgents({ agents: { ag: { bin: ['x'], args: ['--mode', '{nope}'], output: { kind: 'text' } } } }, 'b.json'),
      /unknown placeholder \{nope\}/,
    );
  });

  ok('名字不合规立刻拒绝（它会变成 runtime）', () => {
    assert.throws(() => compileAgents({ agents: { 'Bad-Name': { bin: ['x'], args: ['y'] } } }, 'c.json'), /must match/);
    assert.throws(() => compileAgents({ agents: {} }, 'd.json'), /non-empty "agents"/);
  });

  ok('prompt=stdin 时 argv 里不许再出现 {prompt}', () => {
    assert.throws(
      () => compileAgents({ agents: { ag: { bin: ['x'], args: ['{prompt}'], prompt: 'stdin', output: { kind: 'text' } } } }, 'e.json'),
      /declares prompt=stdin/,
    );
  });

  ok('jsonl 必须有 text_file，json 必须有 text_path', () => {
    assert.throws(() => compileAgents({ agents: { ag: { bin: ['x'], args: ['y'], output: { kind: 'jsonl' } } } }, 'f.json'), /needs "text_file"/);
    assert.throws(() => compileAgents({ agents: { ag: { bin: ['x'], args: ['y'], output: { kind: 'json' } } } }, 'g.json'), /needs "text_path"/);
  });

  // ---- argv 展开 ----
  const reg = compileAgents({
    agents: {
      ag: {
        bin: ['x'],
        args: ['exec', '-s', '{sandbox}'],
        optional: [{ when: 'model', args: ['-m', '{model}'] }, { when: 'cwd', args: ['-C', '{cwd}'] }],
        defaults: { sandbox: 'workspace-write' },
        output: { kind: 'text' },
      },
    },
  }, 'h.json');

  ok('optional 组在变量为空时整组不加（不是留一个空参数）', () => {
    assert.deepEqual(buildArgs(reg.agents.ag, {}), ['exec', '-s', 'workspace-write']);
    assert.deepEqual(buildArgs(reg.agents.ag, { model: 'm1' }), ['exec', '-s', 'workspace-write', '-m', 'm1']);
  });

  ok('显式变量盖过 defaults', () => {
    assert.deepEqual(buildArgs(reg.agents.ag, { sandbox: 'read-only' }), ['exec', '-s', 'read-only']);
  });

  // ---- 输出解析 ----
  ok('jsonl：turn.failed 即使退出码 0 也算失败', () => {
    const def = compileAgents({ agents: { ag: { bin: ['x'], args: ['y'], output: { kind: 'jsonl', text_file: 'last_message', session_path: 'thread_id' } } } }, 'i.json').agents.ag;
    const good = parseOutput(def, { stdout: JSON.stringify({ type: 'thread.started', thread_id: 't1' }) + '\n' + JSON.stringify({ type: 'turn.completed' }), lastMessage: 'DONE' });
    assert.equal(good.text, 'DONE');
    assert.equal(good.session_id, 't1');
    assert.equal(good.error, null);
    const bad = parseOutput(def, { stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'boom' } }), lastMessage: '' });
    assert.equal(bad.error, 'boom');
  });

  ok('json：正文与错误都在固定字段里', () => {
    const def = compileAgents({ agents: { ag: { bin: ['x'], args: ['y'], output: { kind: 'json', text_path: 'result', error_path: 'is_error', session_path: 'session_id', cost_path: 'total_cost_usd' } } } }, 'j.json').agents.ag;
    const r = parseOutput(def, { stdout: JSON.stringify({ result: 'OK', is_error: false, session_id: 's1', total_cost_usd: 0.02 }) });
    assert.equal(r.text, 'OK');
    assert.equal(r.error, null);
    assert.equal(r.cost_usd, 0.02);
    assert.ok(parseOutput(def, { stdout: JSON.stringify({ result: 'no', is_error: true }) }).error);
    assert.ok(parseOutput(def, { stdout: 'not json at all' }).error, 'JSON 解析失败不能当成成功');
  });

  // ---- 可执行文件查找 ----
  ok('Windows 上按 PATHEXT 展开（npm 装的是 .cmd 不是 .exe）', () => {
    const bin = path.join(dir, 'fakeagent' + (process.platform === 'win32' ? '.cmd' : ''));
    fs.writeFileSync(bin, process.platform === 'win32' ? '@echo off\n' : '#!/bin/sh\n');
    const found = resolveBin({ bin: ['fakeagent'], candidates: [] }, { platform: process.platform, env: { ...process.env, PATH: dir } });
    assert.equal(found.path, bin, '试过: ' + found.tried.slice(0, 5).join(', '));
  });

  ok('找不到时报出试过哪些路径', () => {
    const found = resolveBin({ bin: ['definitely-not-here'], candidates: [] }, { platform: process.platform, env: { ...process.env, PATH: dir } });
    assert.equal(found.path, null);
    assert.ok(found.tried.length > 0);
  });

  // ---- 真跑：完成的路径 ----
  await okAsync('真起一个 CLI：completed 并回传正文', async () => {
    const r = await runCliAgent({ name: 'fake', prompt: 'CLI_OK', cwd: dir, registry: compileAgents(GOOD, 'good.json'), timeoutS: 20 });
    assert.equal(r.status, 'completed', r.error);
    assert.equal(r.text.trim(), 'CLI_OK');
    assert.equal(r.meta.agent, 'fake');
  });

  await okAsync('未声明的 agent：报错并列出已声明', async () => {
    const r = await runCliAgent({ name: 'nope', prompt: 'x', registry: compileAgents(GOOD, 'good.json') });
    assert.equal(r.status, 'failed');
    assert.match(r.error, /unknown_cli_agent: nope \(known: fake\)/);
  });

  await okAsync('超时：code=124，不把残输出当成结果', async () => {
    const reg2 = compileAgents({ agents: { slow: { bin: [process.execPath], args: ['-e', 'setTimeout(()=>{}, 30000)'], prompt: 'stdin', output: { kind: 'text' }, timeout_s: 1 } } }, 'slow.json');
    const r = await runCliAgent({ name: 'slow', prompt: 'x', cwd: dir, registry: reg2, timeoutS: 1 });
    assert.equal(r.status, 'failed');
    assert.equal(r.code, 124);
    assert.match(r.error, /timeout after 1s/);
  });

  await okAsync('非零退出：把退出码与 stderr 一起报出来', async () => {
    const reg3 = compileAgents({ agents: { boom: { bin: [process.execPath], args: ['-e', 'console.error("kaput"); process.exit(3)'], prompt: 'stdin', output: { kind: 'text' }, timeout_s: 20 } } }, 'boom.json');
    const r = await runCliAgent({ name: 'boom', prompt: 'x', cwd: dir, registry: reg3, timeoutS: 20 });
    assert.equal(r.status, 'failed');
    assert.equal(r.code, 3);
    assert.match(r.error, /exit=3/);
    assert.match(r.error, /kaput/);
  });

  // ---- 装载层：拼错的名字在「计划能不能跑」这一步被拒 ----
  // 装载层必须拿到协议模块（不是裸函数）：否则 validatePlan 静默降级成结构性检查，
  // 「runtime 形状对不对」这一整层就不存在了。
  const loaded = await loadProtocol(PROTOCOL_DIR);
  assert.equal(loaded.ok, true, 'protocol 装载失败：' + JSON.stringify(loaded.errors || []));
  const parse = loaded.mod.parse;

  ok('计划里 cli:<name> 未声明 —— stage=runtime', () => {
    const plan = { plan_id: 'x', tasks: [{ task_id: 'a', prompt: 'p', runtime: 'cli:ghost' }] };
    const res = checkPlanDoc(plan, { parse, registry: compileAgents(GOOD, 'good.json') });
    assert.equal(res.ok, false);
    assert.equal(res.stage, 'runtime');
    assert.match(res.errors[0].message, /unknown cli agent "ghost"/);
  });

  ok('计划里 cli:<name> 已声明 —— 通过，且形状由 schema 把关', () => {
    const plan = { plan_id: 'x', tasks: [{ task_id: 'a', prompt: 'p', runtime: 'cli:fake' }] };
    const res = checkPlanDoc(plan, { parse, registry: compileAgents(GOOD, 'good.json') });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    const bad = checkPlanDoc({ plan_id: 'x', tasks: [{ task_id: 'a', prompt: 'p', runtime: 'cli:Bad Name' }] }, { parse, registry: compileAgents(GOOD, 'good.json') });
    assert.equal(bad.ok, false);
    assert.equal(bad.stage, 'schema');
  });

  ok('声明表文件不存在不是错误（只是没有可用 CLI agent）', () => {
    const reg4 = loadCliAgents(path.join(dir, 'nope.json'));
    assert.equal(reg4.missing, true);
    assert.deepEqual([...cliRuntimeNames(reg4)], []);
  });
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* 临时目录清不掉不算失败 */
  }
}

console.log('');
console.log('cli agents: ' + pass + '/' + total + ' assertions passed');
