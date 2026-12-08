#!/usr/bin/env node
/**
 * MCP 适配器 —— 让任何会说 MCP 的 agent 直接调用平台，而不用先学这个仓库。
 *
 * 它就是一层投影：**每个工具 = 一次 SDK 调用**，里面没有第二个业务判断。
 * 之所以能这么薄，是因为 SDK 那边已经把「跑计划 / 读详情 / 拿产物」定成了
 * 对 /api/* 的调用；这里再抄一遍逻辑，两个入口就会给出两个答案。
 *
 * 传输是 MCP 的 stdio：一行一个 JSON-RPC 对象。所以这个文件里
 * **一个 console.log 都不能有**（R27 机检）——日志走 stderr，stdout 只走帧。
 */

import readline from 'node:readline';

import { Platform, SdkError } from './index.mjs';
import { str, int } from '../core/config.mjs';

const SERVER_INFO = { name: 'agent-platform', version: '1.0.0' };
const DEFAULT_PROTOCOL = '2024-11-05';

/** 只往 stdout 写帧；别的一切都去 stderr。 */
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function note(text) {
  process.stderr.write('[agent-platform mcp] ' + text + '\n');
}

// ── 连接（懒） ─────────────────────────────────────────────
// 不在启动时连：MCP 宿主会先握手、再列工具，控制台可能那一刻还没起来。
// 真正的连接失败要落在「调用某个工具」上，并且给一句能照做的话。
let AP = null;

async function platform() {
  if (AP) return AP;
  const url = str('CONSOLE_URL', '');
  const port = int('CONSOLE_PORT', 0);
  if (url || port) {
    AP = new Platform({ url: url || 'http://127.0.0.1:' + port });
    return AP;
  }
  // 没给地址就自己找：一键启动在端口被占时会顺延，写死 8790 的宿主会连不上。
  AP = await Platform.discover({});
  note('connected to ' + AP.url);
  return AP;
}

function text(value) {
  const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text: body }] };
}

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

// ── 工具表 ────────────────────────────────────────────────
// 描述写英文：这些字符串是给模型读的接口文档，不是界面文案。
const TOOLS = [
  {
    name: 'plans_list',
    description: 'List every plan the console can see, with task counts and progress. Start here to find a plan id.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => text(await (await platform()).plans()),
  },
  {
    name: 'plan_get',
    description: 'Full detail of one plan: per-task rows, counts, progress, wall clock, critical path, failures. Authoritative state - do not cache it.',
    inputSchema: {
      type: 'object',
      properties: { plan: { type: 'string', description: 'plan id, usually the plan file name without .json' } },
      required: ['plan'],
      additionalProperties: false,
    },
    run: async (a) => text(await (await platform()).plan(String(a.plan))),
  },
  {
    name: 'plan_run',
    description:
      'Start a plan run. With wait=true it polls until every task is terminal and returns the final detail. ' +
      'Runs are resumable, not idempotent: a plan whose ledger is already terminal will not re-run its tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string' },
        wait: { type: 'boolean', description: 'block until the run finishes (default false)' },
        timeout_s: { type: 'number', description: 'how long wait may block, seconds (default 600)' },
      },
      required: ['plan'],
      additionalProperties: false,
    },
    run: async (a) => {
      const p = await platform();
      return text(await p.run(String(a.plan), { wait: a.wait === true, timeoutMs: num(a.timeout_s, 600) * 1000 }));
    },
  },
  {
    name: 'plan_stop',
    description: 'Ask the console to stop a running plan (kills the orchestrator process it spawned).',
    inputSchema: { type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'], additionalProperties: false },
    run: async (a) => text(await (await platform()).stop(String(a.plan))),
  },
  {
    name: 'plan_logs',
    description: 'Orchestrator stdout/stderr lines for a run, with a sequence cursor (pass the returned last_seq as since to tail).',
    inputSchema: {
      type: 'object',
      properties: { plan: { type: 'string' }, since: { type: 'number', description: 'return lines with seq > since (default 0)' } },
      required: ['plan'],
      additionalProperties: false,
    },
    run: async (a) => text(await (await platform()).logs(String(a.plan), { since: num(a.since, 0) })),
  },
  {
    name: 'plan_timeline',
    description: 'Merged timeline: local ledger transitions plus node events, sorted by time. Use it to answer "what actually happened".',
    inputSchema: { type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'], additionalProperties: false },
    run: async (a) => text(await (await platform()).timeline(String(a.plan))),
  },
  {
    name: 'plan_artifacts',
    description: 'List artifacts already pulled onto this machine for a plan (task_id + relative path + size).',
    inputSchema: { type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'], additionalProperties: false },
    run: async (a) => text(await (await platform()).artifacts(String(a.plan))),
  },
  {
    name: 'plan_artifact',
    description: 'Read one artifact. Text artifacts come back as text; binaries are reported with their size instead of being dumped.',
    inputSchema: {
      type: 'object',
      properties: { plan: { type: 'string' }, path: { type: 'string', description: 'relative path as returned by plan_artifacts' } },
      required: ['plan', 'path'],
      additionalProperties: false,
    },
    run: async (a) => {
      const r = await (await platform()).artifact(String(a.plan), String(a.path));
      if (r.text !== undefined) return text(r.text);
      return text({ binary: true, contentType: r.contentType, bytes: r.bytes });
    },
  },
  {
    name: 'node_health',
    description: 'Health of the execution node (Mac): version, workers, protocol, lease settings. Unreachable is normal when the node is asleep.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => text(await (await platform()).health()),
  },
  {
    name: 'node_submit',
    description:
      'Submit a single task straight to the execution node, bypassing plans. Use it for one-off probes; use plan_run for anything with dependencies.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        runtime: { type: 'string', description: 'shell | dsh_next | local_shell | local_dsh (default dsh_next)' },
        timeout_s: { type: 'number' },
        cwd: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    run: async (a) => {
      const body = { prompt: String(a.prompt) };
      if (a.runtime) body.runtime = String(a.runtime);
      if (a.timeout_s !== undefined) body.timeout_s = num(a.timeout_s, 600);
      if (a.cwd) body.cwd = String(a.cwd);
      return text(await (await platform()).submitTask(body));
    },
  },
  {
    name: 'node_task',
    description: 'Get one node task. With wait=true, block until it reaches a terminal status and return the result too.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, wait: { type: 'boolean' }, timeout_s: { type: 'number' } },
      required: ['task_id'],
      additionalProperties: false,
    },
    run: async (a) => {
      const p = await platform();
      if (a.wait === true) {
        return text(await p.waitTask(String(a.task_id), { timeoutMs: num(a.timeout_s, 600) * 1000 }));
      }
      return text(await p.task(String(a.task_id)));
    },
  },
  {
    name: 'node_cancel',
    description: 'Cancel one node task.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'], additionalProperties: false },
    run: async (a) => text(await (await platform()).cancelTask(String(a.task_id))),
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

async function callTool(name, args) {
  const tool = BY_NAME.get(name);
  if (!tool) {
    const err = new Error('unknown tool: ' + name);
    err.code = -32602;
    throw err;
  }
  return tool.run(args || {});
}

// ── JSON-RPC 分发 ─────────────────────────────────────────
async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      const asked = params && params.protocolVersion;
      return reply(id, {
        protocolVersion: asked || DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') return null;
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      try {
        return reply(id, await callTool(name, args));
      } catch (err) {
        // 工具失败是「这次调用失败」，不是协议错误：回 isError，让模型自己改参数重试。
        const message = err instanceof SdkError ? err.message + (err.code ? ' [' + err.code + ']' : '') : String((err && err.message) || err);
        return reply(id, { content: [{ type: 'text', text: message }], isError: true });
      }
    }
    if (isNotification) return null;
    return reply(id, null, { code: -32601, message: 'method not found: ' + method });
  } catch (err) {
    if (isNotification) return null;
    return reply(id, null, { code: -32603, message: String((err && err.message) || err) });
  }
}

function reply(id, result, error) {
  if (id === undefined || id === null) return null;
  const msg = { jsonrpc: '2.0', id };
  if (error) msg.error = error;
  else msg.result = result;
  return msg;
}

// 串行处理：同一个连接上的请求按到达顺序执行。
// 并发处理会让「提交完马上查」这种顺序敏感的调用偶发 404。
let chain = Promise.resolve();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const raw = line.trim();
  if (!raw) return;
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  chain = chain.then(async () => {
    const out = await handle(msg);
    if (out) send(out);
  });
});

rl.on('close', () => {
  // 宿主关掉 stdin 就是「我不用了」：别留一个还连着事件循环的定时器。
  chain.finally(() => process.exit(0));
});

process.on('uncaughtException', (err) => note('uncaught: ' + String((err && err.stack) || err)));
process.on('unhandledRejection', (err) => note('unhandled: ' + String((err && err.stack) || err)));
