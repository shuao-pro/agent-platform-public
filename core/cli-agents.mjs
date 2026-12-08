/**
 * 外部 CLI 助手（codex / claude / 以后任何一个"给一个提示词就干活"的命令行 agent）。
 *
 * 为什么是一张声明表 + 一个通用 runner，而不是每个 CLI 写一份适配：
 * 「怎么起进程」是数据（可执行文件、参数模板、输出怎么解析），不是逻辑。
 * 每个 CLI 写一份适配的后果是：超时、取消、输出截断、Windows 的 .cmd shim、
 * 登录 shell 的 PATH 这些共同的坑各写一遍，然后三份里两份是错的。
 *
 * 所以这里只做三件事：读表、把表的字段变成 argv 和解析规则、按同一套规矩跑进程。
 * 加一个助手 = 在 cli-agents.json 里加一段；它的名字同时就是计划里能写的 runtime。
 *
 * 声明表的形状（每条都在 compileAgents 里被校验，写错就在装载时失败）：
 *   bin           必填，PATH 里找的名字（按顺序）
 *   candidates    可选，先试这些路径（支持 ~），用来对付 sshd 非登录 shell 看不到 ~/.local/bin
 *   args          必填，参数模板；{prompt} 出现则提示词进 argv，否则走 stdin
 *   optional      可选，[{when:"model", args:["-m","{model}"]}] —— 变量有值才追加
 *   prompt        argv | stdin（与 args 里有没有 {prompt} 必须一致，不一致就报错）
 *   env_required  可选，缺这些环境变量就不跑（提前失败，而不是跑出半个结果）
 *   defaults      可选，{sandbox, permission_mode, ...} 供模板占位
 *   output        text | json | jsonl（见下面 parseOutput）
 *   timeout_s     默认超时
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO } from './paths.mjs';

/** 声明表位置。测试与多环境可以覆盖，默认就是仓库根的那一份。 */
export function cliAgentsPath() {
  return process.env.AP_CLI_AGENTS_FILE ? path.resolve(process.env.AP_CLI_AGENTS_FILE) : path.join(REPO, 'cli-agents.json');
}

const NAME_RE = /^[a-z][a-z0-9_]{1,31}$/;
const BACKSLASH = String.fromCharCode(92);
const PLACEHOLDERS = new Set(['prompt', 'cwd', 'model', 'last_message']);
const OUTPUT_KINDS = new Set(['text', 'json', 'jsonl']);

const cache = new Map(); // file -> { key, registry }

/** 读并编译声明表；按 mtime:size 缓存，改文件不用重启。 */
export function loadCliAgents(file = cliAgentsPath()) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    // 表不在不是错误：只用内置 runtime 的部署不该被迫带这个文件。
    return { file, version: 1, agents: {}, missing: true };
  }
  const key = String(st.mtimeMs) + ':' + String(st.size);
  const hit = cache.get(file);
  if (hit && hit.key === key) return hit.registry;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error('cli agents registry is not valid JSON (' + file + '): ' + String((err && err.message) || err));
  }
  const registry = compileAgents(raw, file);
  cache.set(file, { key, registry });
  return registry;
}

/**
 * 模板里的占位符只允许三类：调用方能传的（prompt/cwd/model/last_message）、
 * 以及 defaults 里自己声明的（sandbox / permission_mode 之类）。
 * 允许 defaults 是刻意的：一个 CLI 的开关名是它的方言，不该逼着 runner 认识。
 */
function placeholdersOf(list, where, errors, defaults) {
  const allowed = new Set([...PLACEHOLDERS, ...Object.keys(defaults || {})]);
  for (const item of list) {
    if (typeof item !== 'string') {
      errors.push(where + ' must contain only strings');
      continue;
    }
    for (const m of item.matchAll(/\{([a-z_]+)\}/g)) {
      if (!allowed.has(m[1])) errors.push(where + ' uses unknown placeholder {' + m[1] + '} (declare it in "defaults")');
    }
  }
}

/** 校验 + 归一化。抛错即配置不合法——不要留到派发时才发现。 */
export function compileAgents(raw, file = 'cli-agents.json') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('cli agents registry must be a JSON object (' + file + ')');
  const src = raw.agents;
  if (!src || typeof src !== 'object' || Array.isArray(src) || Object.keys(src).length === 0) {
    throw new Error('cli agents registry needs a non-empty "agents" object (' + file + ')');
  }
  const errors = [];
  const agents = {};
  for (const [name, def] of Object.entries(src)) {
    if (!NAME_RE.test(name)) {
      // 名字会当成 runtime 写进计划（task.runtime），所以必须符合 runtime 的命名。
      errors.push('agent name "' + name + '" must match ' + NAME_RE.source + ' (it becomes a runtime name)');
      continue;
    }
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      errors.push('agent "' + name + '" must be an object');
      continue;
    }
    const bin = Array.isArray(def.bin) ? def.bin.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.trim()) : [];
    if (!bin.length) errors.push('agent "' + name + '" needs a non-empty "bin" array (names to look up in PATH)');
    const candidates = Array.isArray(def.candidates) ? def.candidates.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim()) : [];
    const args = Array.isArray(def.args) ? def.args : [];
    if (!args.length) errors.push('agent "' + name + '" needs a non-empty "args" array');
    const defaults = {};
    for (const [k, v] of Object.entries(def.defaults || {})) {
      if (typeof v === 'string' || typeof v === 'number') defaults[k] = String(v);
      else errors.push('agent "' + name + '" defaults.' + k + ' must be a string or number');
    }
    placeholdersOf(args, 'agent "' + name + '" args', errors, defaults);
    const optional = [];
    for (const [i, o] of (Array.isArray(def.optional) ? def.optional : []).entries()) {
      if (!o || typeof o !== 'object') {
        errors.push('agent "' + name + '" optional[' + i + '] must be an object');
        continue;
      }
      if (typeof o.when !== 'string' || !o.when) {
        errors.push('agent "' + name + '" optional[' + i + '] needs "when" (the variable that must be set)');
        continue;
      }
      if (!Array.isArray(o.args) || !o.args.length) {
        errors.push('agent "' + name + '" optional[' + i + '] needs a non-empty "args" array');
        continue;
      }
      placeholdersOf(o.args, 'agent "' + name + '" optional[' + i + '] args', errors, defaults);
      optional.push({ when: o.when, args: o.args.slice() });
    }
    const usesPromptArg = args.some((a) => a.includes('{prompt}')) || optional.some((o) => o.args.some((a) => a.includes('{prompt}')));
    const declaredPrompt = def.prompt === undefined ? null : String(def.prompt);
    if (declaredPrompt !== null && declaredPrompt !== 'argv' && declaredPrompt !== 'stdin') {
      errors.push('agent "' + name + '" prompt must be "argv" or "stdin"');
    }
    const promptMode = declaredPrompt || (usesPromptArg ? 'argv' : 'stdin');
    if (promptMode === 'argv' && !usesPromptArg) errors.push('agent "' + name + '" declares prompt=argv but no args element contains {prompt}');
    if (promptMode === 'stdin' && usesPromptArg) errors.push('agent "' + name + '" declares prompt=stdin but an args element contains {prompt}');
    const out = def.output && typeof def.output === 'object' ? def.output : { kind: 'text' };
    const kind = String(out.kind || 'text');
    if (!OUTPUT_KINDS.has(kind)) errors.push('agent "' + name + '" output.kind must be one of ' + [...OUTPUT_KINDS].join(', '));
    if (kind === 'json' && !out.text_path) errors.push('agent "' + name + '" output.kind=json needs "text_path" (where the answer sits in the JSON)');
    if (kind === 'jsonl' && !out.text_file) {
      // jsonl 事件流里正文通常不完整：这条路径告诉 runner 去哪个文件拿最后一条消息。
      errors.push('agent "' + name + '" output.kind=jsonl needs "text_file" (the variable holding the file with the final message)');
    }
    const runsOn = def.runs_on === undefined ? 'any' : String(def.runs_on);
    if (!['any', 'mac', 'windows'].includes(runsOn)) errors.push('agent "' + name + '" runs_on must be any|mac|windows');
    const envRequired = Array.isArray(def.env_required) ? def.env_required.filter((e) => typeof e === 'string' && e) : [];
    const envExtra = {};
    for (const [k, v] of Object.entries(def.env_extra || {})) {
      if (typeof v !== 'string') errors.push('agent "' + name + '" env_extra.' + k + ' must be a string');
      else envExtra[k] = v;
    }
    agents[name] = {
      name,
      description: typeof def.description === 'string' ? def.description : '',
      description_en: typeof def.description_en === 'string' ? def.description_en : '',
      runs_on: runsOn,
      bin,
      candidates,
      args: args.slice(),
      optional,
      prompt: promptMode,
      defaults,
      env_required: envRequired,
      env_extra: envExtra,
      output: {
        kind,
        text_file: typeof out.text_file === 'string' ? out.text_file : null,
        text_path: typeof out.text_path === 'string' ? out.text_path : null,
        error_path: typeof out.error_path === 'string' ? out.error_path : null,
        session_path: typeof out.session_path === 'string' ? out.session_path : null,
        cost_path: typeof out.cost_path === 'string' ? out.cost_path : null,
      },
      timeout_s: Number(def.timeout_s) > 0 ? Number(def.timeout_s) : 1800,
    };
  }
  if (errors.length) throw new Error('cli agents registry invalid (' + file + '): ' + errors.join('; '));
  return { file, version: raw.version || 1, agents, missing: false };
}

/** 这些 runtime 由声明表提供（而不是内置的 dsh_next / shell / local_*）。 */
/**
 * 计划里写的是 runtime，而 runtime 是协议的封闭枚举。CLI agent 用 "cli:<name>"
 * 这种带前缀的写法，好处是两边都不用改协议 schema 的 enum：看计划的人一眼知道
 * 「这不是节点上的运行时，是本机的一个 CLI 适配器」，拼错也会被装载层当场拒掉，
 * 而不是跑到节点上才报 unknown runtime。
 */
export const CLI_PREFIX = 'cli:';

export function cliRuntimeFor(name) {
  return CLI_PREFIX + name;
}

export function isCliRuntime(rt) {
  return typeof rt === 'string' && rt.startsWith(CLI_PREFIX);
}

export function cliAgentName(rt) {
  return isCliRuntime(rt) ? rt.slice(CLI_PREFIX.length) : null;
}

export function cliRuntimeNames(registry) {
  return new Set(Object.keys((registry && registry.agents) || {}));
}

function expandHome(p) {
  if (p.startsWith('~/') || p === '~') return path.join(os.homedir(), p.slice(1));
  return p;
}

/**
 * 找到可执行文件。
 * Windows 上要按 PATHEXT 展开（npm 装的是 codex.cmd，不是 codex）。
 * 找不到就报「试过哪些路径」——只说「找不到 codex」等于让人自己重演一遍排查。
 */
export function resolveBin(def, opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const exts = platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const tried = [];
  const programs = def.bin || [];
  const variants = [];
  for (const b of programs) {
    if (platform === 'win32' && !/\.[a-z0-9]+$/i.test(b)) for (const e of exts) variants.push(b + e.toLowerCase());
    variants.push(b);
  }
  for (const c of def.candidates || []) {
    const abs = expandHome(c);
    tried.push(abs);
    if (fs.existsSync(abs)) return { path: abs, tried };
  }
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const v of variants) {
    if (v.includes('/') || v.includes(BACKSLASH)) {
      tried.push(v);
      if (fs.existsSync(v)) return { path: v, tried };
      continue;
    }
    for (const d of dirs) {
      const abs = path.join(d, v);
      tried.push(abs);
      if (fs.existsSync(abs)) return { path: abs, tried };
    }
  }
  return { path: null, tried };
}

/** 模板 -> argv。空值变量所在的 optional 组整组不加，而不是留一个空参数。 */
export function buildArgs(def, vars = {}) {
  const all = { ...def.defaults };
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined && v !== null && v !== '') all[k] = String(v);
  }
  const sub = (list) => list.map((a) => a.replace(/\{([a-z_]+)\}/g, (_, k) => (all[k] === undefined ? '' : all[k])));
  const out = sub(def.args);
  for (const o of def.optional || []) {
    if (all[o.when] === undefined || all[o.when] === '') continue;
    out.push(...sub(o.args));
  }
  return out;
}

/** 从 JSON 里按 'a.b.c' 取值；取不到就 undefined（不抛，调用方决定这是不是错误）。 */
export function pickPath(obj, dotted) {
  if (!dotted) return undefined;
  let cur = obj;
  for (const k of String(dotted).split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[k];
  }
  return cur;
}

/**
 * 把进程输出变成 { text, session_id, cost_usd, error }。
 * 三种形态：
 *   text  —— stdout 就是正文
 *   json  —— stdout 是一个 JSON 文档，正文在 text_path
 *   jsonl —— stdout 是事件流（一行一个 JSON），正文在 text_file 指向的文件里
 * 事件流里出现 turn.failed / error 事件，即使退出码是 0 也算失败：
 * 那是「它自己说没干成」，比退出码更权威。
 */
export function parseOutput(def, { stdout = '', lastMessage = null } = {}) {
  const out = def.output || { kind: 'text' };
  if (out.kind === 'text') return { text: stdout, session_id: null, cost_usd: null, error: null };
  if (out.kind === 'json') {
    let doc;
    try {
      doc = JSON.parse(stdout);
    } catch {
      return { text: stdout, session_id: null, cost_usd: null, error: 'cli output is not JSON: ' + stdout.trim().slice(0, 300) };
    }
    const flag = pickPath(doc, out.error_path);
    const text = pickPath(doc, out.text_path);
    const err = flag === true ? 'cli reported is_error' : null;
    return {
      text: typeof text === 'string' ? text : text === undefined ? '' : JSON.stringify(text),
      session_id: pickPath(doc, out.session_path) || null,
      cost_usd: typeof pickPath(doc, out.cost_path) === 'number' ? pickPath(doc, out.cost_path) : null,
      error: err,
    };
  }
  // jsonl
  let session = null;
  let failure = null;
  for (const line of String(stdout).split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    if ((ev.type === 'thread.started' || ev.type === 'session.started') && ev.thread_id) session = ev.thread_id;
    if (ev.type === 'turn.failed') failure = String(pickPath(ev, 'error.message') || 'turn failed');
    if (ev.type === 'error' && !failure) failure = String(ev.message || 'error event');
  }
  const text = lastMessage === null || lastMessage === undefined ? '' : String(lastMessage);
  return { text, session_id: session, cost_usd: null, error: failure };
}

/**
 * Windows 的 .cmd 垫片必须经 cmd.exe 才能执行；直接 spawn 一个 .cmd 会 ENOENT 或 EINVAL。
 * /d 跳过 AutoRun，/s 让 cmd 只剥掉最外层一对引号，于是参数里的空格保持原样。
 */
function spawnSpec(binPath, args, platform) {
  const isShim = /\.(cmd|bat)$/i.test(binPath);
  if (platform !== 'win32' || !isShim) return { cmd: binPath, args, options: {} };
  const quote = (s) => '"' + String(s).replace(/"/g, '""') + '"';
  const line = [quote(binPath), ...args.map(quote)].join(' ');
  return {
    cmd: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', '"' + line + '"'],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * 跑一个 CLI 助手。返回 { status, text, error, code, duration_ms, meta }，
 * 与 runtime-shell / runtime-acp 的返回形状一致——上层不用为「谁跑的」分叉。
 */
export function runCliAgent(opts) {
  const {
    name,
    prompt,
    cwd,
    model,
    timeoutS,
    env = process.env,
    registry = loadCliAgents(),
    onEvent = null,
    platform = process.platform,
  } = opts || {};
  return new Promise((resolve) => {
    const def = registry.agents && registry.agents[name];
    if (!def) {
      resolve({ status: 'failed', text: '', error: 'unknown_cli_agent: ' + name + ' (known: ' + Object.keys((registry && registry.agents) || {}).join(', ') + ')', code: -1, duration_ms: 0, meta: { agent: name } });
      return;
    }
    const missing = def.env_required.filter((k) => !env[k]);
    if (missing.length) {
      resolve({ status: 'failed', text: '', error: 'cli_agent_missing_env: ' + name + ' needs ' + missing.join(', '), code: -1, duration_ms: 0, meta: { agent: name } });
      return;
    }
    const found = resolveBin(def, { platform, env });
    if (!found.path) {
      const tail = found.tried.length > 40 ? found.tried.slice(0, 40).join(', ') + ', … (' + found.tried.length + ' paths)' : found.tried.join(', ');
      resolve({ status: 'failed', text: '', error: 'cli_agent_not_installed: ' + name + ' — tried ' + tail, code: -1, duration_ms: 0, meta: { agent: name } });
      return;
    }
    let dir = null;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-cli-'));
    } catch {
      /* 建不出临时目录就退化成无 last_message */
    }
    const lastMessage = path.join(dir || os.tmpdir(), 'last-message.txt');
    try {
      fs.writeFileSync(lastMessage, '');
    } catch {
      /* 有的 CLI 自己会写；写不了就让 parse 拿到空文本 */
    }
    const vars = { prompt, cwd: cwd || process.cwd(), model, last_message: lastMessage };
    const args = buildArgs(def, vars);
    const spec = spawnSpec(found.path, args, platform);
    const started = Date.now();
    const child = spawn(spec.cmd, spec.args, {
      cwd: cwd || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...env, ...def.env_extra },
      detached: false,
      ...(spec.options || {}),
    });
    let out = '';
    let err = '';
    let timedOut = false;
    const cleanup = () => {
      if (!dir) return;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 临时目录残留不影响结论 */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退 */
      }
    }, Math.max(1, timeoutS || def.timeout_s) * 1000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (out.length > 400000) out = out.slice(-300000);
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 60000) err = err.slice(-30000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      cleanup();
      resolve({ status: 'failed', text: out, error: 'spawn failed: ' + e.message, code: -1, duration_ms: Date.now() - started, meta: { agent: name, bin: found.path } });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let lastMessageText = null;
      try {
        lastMessageText = fs.readFileSync(lastMessage, 'utf8');
      } catch {
        lastMessageText = null;
      }
      cleanup();
      const parsed = parseOutput(def, { stdout: out, lastMessage: lastMessageText });
      const meta = { agent: name, bin: found.path, session_id: parsed.session_id, cost_usd: parsed.cost_usd };
      const emit = (type, extra) => {
        if (typeof onEvent === 'function') {
          try {
            onEvent(type, extra);
          } catch {
            /* 观察不能反过来把任务搞死 */
          }
        }
      };
      if (timedOut) {
        emit('cli.timeout', { after_s: timeoutS || def.timeout_s });
        resolve({ status: 'failed', text: out.slice(-300000), error: 'timeout after ' + (timeoutS || def.timeout_s) + 's', code: 124, duration_ms: Date.now() - started, meta });
        return;
      }
      if (parsed.error) {
        emit('cli.failed', { detail: parsed.error.slice(0, 300) });
        resolve({ status: 'failed', text: parsed.text || out.slice(-300000), error: parsed.error, code: code === null ? -1 : code, duration_ms: Date.now() - started, meta });
        return;
      }
      if (code !== 0) {
        const detail = 'exit=' + code + (err.trim() ? '; stderr: ' + err.trim().slice(-2000) : '');
        emit('cli.exit', { code });
        resolve({ status: 'failed', text: parsed.text || out.slice(-300000), error: detail, code, duration_ms: Date.now() - started, meta });
        return;
      }
      emit('cli.exit', { code: 0 });
      resolve({ status: 'completed', text: parsed.text || out.slice(-300000), error: null, code: 0, duration_ms: Date.now() - started, meta });
    });
    if (def.prompt === 'stdin') {
      try {
        child.stdin.end(String(prompt || ''));
      } catch {
        /* stdin 关不上就让 CLI 自己报错 */
      }
    } else {
      try {
        child.stdin.end();
      } catch {
        /* 同上 */
      }
    }
  });
}
