/**
 * ACP 会话驱动 —— 两端共用的「跑一次 agent」实现。
 *
 * 控制面（Windows 的 local_dsh）和执行节点（Mac 的 dsh_next）都需要：
 * 起子进程 → initialize → session/new → session/prompt → 收流 → 关会话。
 * 这段逻辑以前在 localruntime.mjs 和 node-mac/gateway.py 的 AcpRuntime 里
 * 各写一遍，行为容易漂移；现在只有这一份。
 *
 * 三条踩过的坑写进实现里：
 *   1. Windows 上 node 不能 spawn .cmd（EINVAL），所以统一 spawn node + lib/bin.js。
 *   2. 最小环境里 APPDATA/HOME 可能为空，path.join 会拼出相对路径 → 子进程瞬退，
 *      唯一症状是 60 秒后 "acp timeout: initialize"。所以入口按候选列表探测，
 *      并且监听 child 的 exit 提前失败，把 stderr 尾巴带进错误里。
 *   3. session/prompt 的 timeout 由任务自己的 timeout_s 决定，不能套全局默认值。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 候选列表跨平台排列，先命中先返回；找不到就返回第一个候选，让错误信息可读。 */
export function resolveDshEntry(explicit = process.env.DSH_ENTRY || '') {
  if (explicit) return explicit;
  const home = os.homedir();
  const appData = process.env.APPDATA || '';
  const libTail = path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  const candidates = [
    appData && path.join(appData, 'npm', libTail),
    path.join(home, 'AppData', 'Roaming', 'npm', libTail),
    path.join(home, '.local', 'lib', libTail),
    path.join(home, '.dsh', 'profiles', libTail),
    path.join(home, '.npm-global', 'lib', libTail),
    '/usr/local/lib' + '/' + libTail,
    process.platform === 'win32' ? 'C:\\nvm4w\\nodejs\\' + libTail : null,
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* 换下一个候选 */
    }
  }
  return candidates[0] || 'dsh';
}

/** dsh 的 profile 根目录：$DSH_HOME 或 ~/.dsh，下面是 profiles/<name>。 */
export function profilesRoot() {
  const home = process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh');
  return path.join(home, 'profiles');
}

/** 这台机器上有没有这个 profile。不存在时 dsh 自己会 exit 1，但那时已经在子进程里了。 */
export function profileExists(name) {
  if (!name) return false;
  try {
    return fs.statSync(path.join(profilesRoot(), String(name))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * profile + 可选 patch 叠层 → dsh 启动参数。
 *
 * 只在这里拼一次：控制面（local_dsh）和节点（dsh_next）如果各拼一份，
 * 迟早会出现"本机认 --patch、Mac 上不认"这种只在一边复现的差异。
 */
export function profileArgs({ profile, patch } = {}) {
  const args = ['--profile', profile || 'acp'];
  if (patch) args.push('--patch', patch);
  return args;
}

function spawnEntry(entry, args, opts) {
  const isScript = /\.(?:c|m)?js$/.test(entry);
  const cmd = isScript ? process.execPath : entry;
  const argv = isScript ? [entry, ...args] : args;
  return spawn(cmd, argv, opts);
}

/**
 * 一条 ACP 会话。
 * onUpdate(params) 每次 session/update 触发一次，用于把 runtime.* 事件落库。
 */
export class AcpSession {
  constructor({ entry, args = ['--profile', 'acp'], cwd, env, onUpdate } = {}) {
    this.entry = entry || resolveDshEntry();
    this.cwd = cwd || process.cwd();
    this.onUpdate = onUpdate || null;
    this.updates = 0;
    this.textParts = [];
    this.stderrTail = [];
    this.pending = new Map();
    this.seq = 0;
    this.buf = '';
    this.closed = false;
    this.exitInfo = null;
    this.exited = new Promise((resolve) => (this._resolveExit = resolve));

    try {
      fs.mkdirSync(this.cwd, { recursive: true });
    } catch {
      /* 建不成就让子进程自己报错 */
    }

    this.child = spawnEntry(this.entry, args, {
      cwd: this.cwd,
      env: Object.assign({}, process.env, { DSH_LOCAL_LLM_KEY: process.env.DSH_LOCAL_LLM_KEY || 'dummy' }, env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child.stderr.on('data', (d) => {
      this.stderrTail.push(d.toString().trim());
      if (this.stderrTail.length > 30) this.stderrTail = this.stderrTail.slice(-30);
    });

    this.child.on('error', (err) => this._failAll(new Error('spawn failed: ' + err.message)));

    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      this._resolveExit({ code, signal });
      this._failAll(new Error(this.exitMessage()));
    });

    this.child.stdout.on('data', (d) => this._feed(d.toString()));
  }

  exitMessage() {
    const tail = this.stderrTail.join('\n').slice(-400);
    const info = this.exitInfo || {};
    return 'runtime exited (code=' + info.code + ' signal=' + info.signal + ') entry=' + this.entry + (tail ? ' | ' + tail : '');
  }

  _failAll(err) {
    for (const [, slot] of this.pending) slot.reject(err);
    this.pending.clear();
  }

  _feed(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const slot = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(JSON.stringify(msg.error)));
        else slot.resolve(msg.result || {});
      } else if (msg.method === 'session/update') {
        this.updates += 1;
        const update = (msg.params && msg.params.update) || {};
        if (update.sessionUpdate === 'agent_message_chunk') {
          const t = (update.content && update.content.text) || '';
          if (t) this.textParts.push(t);
        }
        if (this.onUpdate) {
          try {
            this.onUpdate(msg.params || {});
          } catch {
            /* 回调不该打断会话 */
          }
        }
      }
    }
  }

  call(method, params, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      if (this.exitInfo) {
        reject(new Error(this.exitMessage()));
        return;
      }
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        reject(new Error('write failed: ' + String((err && err.message) || err)));
        return;
      }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('acp timeout: ' + method));
        }
      }, timeoutMs);
      timer.unref?.();
    });
  }

  notify(method, params) {
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      /* 子进程已退出，后续 call 会报出来 */
    }
  }

  text() {
    return this.textParts.join('').trim();
  }

  stderr() {
    // 够长才能同时容下启动 warning 与末尾报错；解析激活状态靠这段文本。
    return this.stderrTail.join('\n').slice(-2000);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._failAll(new Error('session closed'));
    try {
      this.child.stdin.end();
    } catch {
      /* 已关 */
    }
    try {
      this.child.kill();
    } catch {
      /* 已退 */
    }
  }
}

/**
 * 启动阶段"叠层没生效"的识别。
 *
 * dsh 对 patch 里的错误只打一行 warning（"1 entry did not activate" /
 * 'unknown preset "x"'）就继续启动：插件没挂上，会话照常跑，权限、工具集
 * 全是默认值。对"只读评审"这种靠配置收边界的助手，这意味着它悄悄变成了
 * 全权 agent —— 而我们直到它把文件改了都不会知道。
 *
 * 只在显式要求了 --patch 时检查：默认 profile 里的可选插件本来就可能不激活，
 * 那种 warning 不该让所有任务失败。
 */
const INACTIVE_RE = /did not activate|unknown preset|failed to activate/i;

/** 会话起来后立刻验一遍叠层有没有真的生效；没生效直接抛，别发 prompt。 */
export async function verifyActivation(session, { waitMs = 150 } = {}) {
  // 警告是启动时打的，正常已在缓冲里；给一点余量等它刷出来。
  await new Promise((r) => setTimeout(r, waitMs));
  const bad = profileActivationProblem(session.stderr());
  if (bad) throw new Error('profile_not_activated: ' + bad);
}

export function profileActivationProblem(stderrText) {
  const txt = String(stderrText || '');
  if (!INACTIVE_RE.test(txt)) return null;
  // 保留全部命中行：第一行只说「有 1 项没激活」，第二行才说清是哪一项为什么。
  const hits = txt.split('\n').filter((l) => INACTIVE_RE.test(l)).map((l) => l.trim());
  return hits.join(' | ').slice(0, 300);
}

/**
 * 跑一次完整会话，不抛异常：返回 { status, text, error, duration_ms, updates, session_id, stderr }。
 * 调用方拿到 status 后自己决定落库与事件，节点与控制面因此行为一致。
 */
export async function runAcpOnce({ prompt, cwd, timeoutMs = 900000, entry, env, args, onUpdate, onSession } = {}) {
  const started = Date.now();
  // args 为空时 AcpSession 用默认的 --profile acp；指定 agent 的调用方显式传入。
  const session = new AcpSession({ entry, cwd, env, args, onUpdate });
  const done = (status, text, error, extra = {}) => {
    session.close();
    return Object.assign({ status, text, error, duration_ms: Date.now() - started, updates: session.updates, stderr: session.stderr() }, extra);
  };

  let guard;
  const deadline = new Promise((resolve) => {
    guard = setTimeout(() => resolve({ __timeout: true }), timeoutMs + 30000);
    guard.unref?.();
  });

  // 只有显式带了叠层才把"没激活"当致命：默认 profile 的可选插件不激活是常态。
  const strictActivation = Array.isArray(args) && args.includes('--patch');

  const run = (async () => {
    await session.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }, 60000);
    session.notify('notifications/initialized', {});
    const sess = await session.call('session/new', { cwd: session.cwd, mcpServers: [] }, 60000);
    if (strictActivation) await verifyActivation(session);
    if (onSession) onSession(sess.sessionId);
    const result = await session.call('session/prompt', {
      sessionId: sess.sessionId,
      prompt: [{ type: 'text', text: prompt }],
    }, timeoutMs);
    return { sessionId: sess.sessionId, stop: result && result.stopReason };
  })();

  let outcome;
  try {
    outcome = await Promise.race([run, deadline]);
  } catch (err) {
    clearTimeout(guard);
    return done('failed', session.text(), String((err && err.message) || err));
  }
  clearTimeout(guard);

  if (outcome && outcome.__timeout) {
    return done('failed', session.text(), 'runtime timed out after ' + timeoutMs + 'ms');
  }
  const text = session.text();
  if (outcome.stop === 'end_turn') return done('completed', text, null, { session_id: outcome.sessionId });
  return done('failed', text, 'stop_reason=' + outcome.stop, { session_id: outcome.sessionId });
}
