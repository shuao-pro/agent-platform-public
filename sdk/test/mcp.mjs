#!/usr/bin/env node
/**
 * MCP 适配器的回归。
 *
 *   node sdk/test/mcp.mjs
 *
 * 守两件事：
 *   1. **stdout 只有帧**。MCP 宿主按行解析 JSON-RPC，一行多余的日志就足以让整个
 *      连接失效；而且这种错误在本地测试里最容易被忽略（人只看结果对不对）。
 *   2. **工具是投影**。每个 tools/call 必须落到 SDK 的同名调用上，
 *      参数错了要变成 isError 让模型重试，协议本身不能坏。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startConsole } from '../../orchestrator/console/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const MCP = path.join(REPO, 'sdk', 'mcp.mjs');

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));
const plansDir = path.join(root, 'plans');
const stateDir = path.join(root, 'state');
const artifactDir = path.join(root, 'artifacts');
fs.mkdirSync(plansDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(path.join(plansDir, 'mcp-fixture.json'), JSON.stringify({
  plan_id: 'mcp-fixture',
  tasks: [{ task_id: 'only', prompt: 'echo MCP_OK', runtime: 'local_shell', expect: 'MCP_OK', timeout_s: 60 }],
}, null, 2));

const app = await startConsole({
  host: '127.0.0.1', port: 0, plansDir, stateDir, artifactDir,
  gateway: stubGateway, log: quiet(), watch: false, connectEvents: false, allowRun: true,
});

const child = spawn(process.execPath, [MCP], {
  cwd: REPO,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: Object.assign({}, process.env, { CONSOLE_URL: app.url.replace(/\/+$/, ''), CONSOLE_TOKEN: '' }),
});

const lines = [];
const rl = readline.createInterface({ input: child.stdout });
rl.on('line', (line) => lines.push(line));
let stderr = '';
child.stderr.on('data', (d) => {
  stderr += d;
});

const waiters = new Map();
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return; // 交给「stdout 每行都是 JSON」那条用例去报
  }
  const w = waiters.get(msg.id);
  if (w) {
    waiters.delete(msg.id);
    w(msg);
  }
});

let seq = 0;
function rpc(method, params, { id = ++seq } = {}) {
  const msg = { jsonrpc: '2.0', id, method, params };
  const p = new Promise((resolve, reject) => {
    waiters.set(id, resolve);
    setTimeout(() => {
      if (waiters.delete(id)) reject(new Error('no response to ' + method + ' within 30s'));
    }, 30000).unref();
  });
  child.stdin.write(JSON.stringify(msg) + '\n');
  return p;
}

function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

await ok('initialize 回协议版本与 serverInfo', async () => {
  const r = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test' } });
  assert.equal(r.jsonrpc, '2.0');
  assert.equal(r.result.serverInfo.name, 'agent-platform');
  assert.equal(r.result.protocolVersion, '2024-11-05');
  assert.deepEqual(r.result.capabilities.tools, {});
  notify('notifications/initialized', {});
});

await ok('tools/list 的每个工具都有名字、描述和 object schema', async () => {
  const r = await rpc('tools/list', {});
  const tools = r.result.tools;
  assert.ok(tools.length >= 12, '工具太少：' + tools.length);
  for (const t of tools) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.description && t.description.length > 10, t.name + ' 缺描述');
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.inputSchema.properties, t.name + ' 缺 properties');
  }
  const names = tools.map((t) => t.name);
  for (const want of ['plans_list', 'plan_get', 'plan_run', 'plan_logs', 'plan_artifacts', 'plan_artifact', 'node_health']) {
    assert.ok(names.includes(want), '缺工具 ' + want);
  }
});

await ok('tools/call plans_list 返回可解析的 JSON 文本', async () => {
  const r = await rpc('tools/call', { name: 'plans_list', arguments: {} });
  assert.equal(r.result.isError, undefined);
  assert.equal(r.result.content[0].type, 'text');
  const plans = JSON.parse(r.result.content[0].text);
  assert.ok(plans.some((p) => p.id === 'mcp-fixture'));
});

await ok('tools/call 业务失败 -> isError，协议不坏', async () => {
  const r = await rpc('tools/call', { name: 'plan_get', arguments: { plan: 'nope' } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /unknown_plan/);
});

await ok('未知工具 -> isError，不崩连接', async () => {
  const r = await rpc('tools/call', { name: 'nope_tool', arguments: {} });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /unknown tool/);
  // 连接还活着：顺手再要一次工具表。
  const again = await rpc('tools/list', {});
  assert.ok(again.result.tools.length >= 12);
});

await ok('plan_run(wait) 通过 MCP 也能等到收尾', async () => {
  const r = await rpc('tools/call', { name: 'plan_run', arguments: { plan: 'mcp-fixture', wait: true, timeout_s: 120 } });
  assert.equal(r.result.isError, undefined);
  const out = JSON.parse(r.result.content[0].text);
  assert.equal(out.detail.progress.final, true);
  assert.equal(out.detail.tasks[0].status, 'completed');
});

await ok('坏 JSON 一行 -> -32700，连接继续可用', async () => {
  child.stdin.write('{not json\n');
  await new Promise((r) => setTimeout(r, 200));
  const r = await rpc('ping', {});
  assert.deepEqual(r.result, {});
});

await ok('stdout 每一行都是合法 JSON-RPC', async () => {
  for (const line of lines) {
    const msg = JSON.parse(line); // 抛就是失败
    assert.equal(msg.jsonrpc, '2.0');
    assert.ok('id' in msg || msg.error, '无 id 且无 error 的行不合法');
  }
});

await ok('关掉 stdin 就退出，不留进程', async () => {
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  child.stdin.end();
  const code = await Promise.race([
    exited,
    new Promise((_, rej) => setTimeout(() => rej(new Error('10s 内没有退出')), 10000)),
  ]);
  assert.equal(code, 0);
});

await ok('适配器源码里没有 console.log（stdout 只能走帧）', async () => {
  const src = fs.readFileSync(MCP, 'utf8');
  assert.doesNotMatch(src, /console\.log\(/);
});

await app.close();
fs.rmSync(root, { recursive: true, force: true });
if (stderr) console.log('    (mcp stderr: ' + stderr.trim().split('\n').slice(0, 3).join(' | ') + ')');

console.log('');
console.log('mcp: ' + passed + ' assertions hold' + (process.exitCode ? '，有失败' : ''));
process.exit(process.exitCode || 0);
