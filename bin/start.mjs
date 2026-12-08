#!/usr/bin/env node
/**
 * 一键启动 —— 一条命令把控制台拉起来，等它真的能答，再把地址交给人。
 *
 * 它只做四件控制台自己做不了的事：
 *   1. 选端口   8790 被别的服务占着时自动往后找，并说清占用者，而不是甩一句 EADDRINUSE
 *   2. 等就绪   地址在 /api/meta 真的返回之后才打印 —— 「进程起来了」不等于「能用了」
 *   3. 开浏览器 双击或一条命令时，给人一个能点的窗口（--no-open 关掉）
 *   4. 收尾     Ctrl+C 一次优雅关闭，两次强退；关完再确认端口已释放
 *
 * 它不做的事（硬约束，见 protocol/boundaries.json 的 R25）：
 *   - 不自己 spawn 编排器或节点：「跑」只有控制台一个入口（POST /api/plan/:id/run）
 *   - 不碰 ACP、不拼 SSE、不读台账：它只认识 /api/meta 与 /api/plans 两个 HTTP 接口
 *   - 不做完整体检：那是 ap doctor；这里只挑「起不来」的几项（node 版本、端口、计划、节点）
 *
 * 用法：
 *   node bin/start.mjs [--port 8790] [--host 127.0.0.1] [--no-open] [--no-run] [计划名]
 *   node bin/start.mjs --check [--json]
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { startConsole } from '../orchestrator/console/server.mjs';
import { createLogger } from '../core/log.mjs';
import { parseArgs } from '../core/args.mjs';
import { int, str } from '../core/config.mjs';
import { PLANS_DIR, STATE_DIR, LOG_DIR, REPO } from '../core/paths.mjs';
import { describePort } from '../core/ports.mjs';
import { clientFromEnv } from '../core/gateway-client.mjs';
import { t, getLang, pickLang, setLang, stripLangArgs } from '../core/i18n.mjs';
import { dw, pad } from '../core/text.mjs';

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
  } catch {
    return '?';
  }
})();

const SIG = { ok: '✓', warn: '!', fail: '✗' };
const PORT_SPAN = 20;

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

/** 端口空不空：能 bind 上就是空的（不 connect，避免把「有防火墙」误判成「被占用」）。 */
function canBind(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

/**
 * 从 want 往后找一个能监听的口。被占的端口连同占用者一起记下来，
 * 启动时只打印第一个 —— 剩下的写日志，免得刷屏。
 */
async function pickPort(want, host, span = PORT_SPAN) {
  const skipped = [];
  for (let i = 0; i < span; i += 1) {
    const p = want + i;
    if (await canBind(p, host)) return { port: p, skipped };
    // 只查第一个被占端口的占用者：调用方也只打印第一个，而查一次在 Windows 上
    // 是 netstat + powershell 两次进程启动 —— 20 个端口全查就是几十秒。
    let owner = '';
    if (skipped.length === 0) {
      try {
        owner = await describePort(p);
      } catch {
        /* 查不到占用者不影响换端口 */
      }
    }
    skipped.push({ port: p, owner });
  }
  return { port: 0, skipped };
}

function apiUrl(base, tail, token) {
  const url = base + tail;
  if (!token) return url;
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

/** 带重试的请求：服务刚 listen 完仍有极小概率来不及装配 handler。 */
async function fetchJson(url, tries = 1, init = {}) {
  let last = { ok: false, status: 0, body: null };
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url, Object.assign({ method: 'GET' }, init, { signal: AbortSignal.timeout(5000) }));
      const text = await res.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text.slice(0, 300) };
      }
      last = { ok: res.ok, status: res.status, body };
      if (res.ok) return last;
    } catch (err) {
      last = { ok: false, status: 0, body: { error: String((err && err.message) || err) } };
    }
    if (i + 1 < tries) await sleep(120);
  }
  return last;
}

/**
 * 开浏览器。三个平台各一条命令；失败只警告 —— 无图形界面的机器上
 * 打开失败不该让「服务已经起来」这件事变成一次报错退出。
 */
function openBrowser(url) {
  const spec = process.platform === 'win32'
    ? { cmd: 'cmd.exe', args: ['/c', 'start', '', url] }
    : process.platform === 'darwin'
      ? { cmd: 'open', args: [url] }
      : { cmd: 'xdg-open', args: [url] };
  try {
    const child = spawn(spec.cmd, spec.args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* 没有浏览器就是没有，不影响服务 */ });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/**
 * 控制台的日志默认是给人看的 JSON 行（launchd 收 stderr）。双击启动时那是噪音，
 * 所以这里全部落 runtime/logs/start-<时间>.log，终端只留警告与错误。
 */
function makeLogger(file) {
  let stream = null;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    stream = fs.createWriteStream(file, { flags: 'a' });
  } catch {
    stream = null;
  }
  const build = (tag) => {
    const inner = createLogger(tag, stream ? { stream } : {});
    const shout = (level) => (m) => process.stderr.write(SIG.warn + ' ' + level + ': ' + String(m) + '\n');
    return {
      debug: (m, f) => inner.debug(m, f),
      info: (m, f) => inner.info(m, f),
      warn: (m, f) => {
        inner.warn(m, f);
        shout('warn')(m);
      },
      error: (m, f) => {
        inner.error(m, f);
        shout('error')(m);
      },
      child: (sub) => build(tag + '.' + sub),
    };
  };
  return {
    log: build('start'),
    close() {
      try {
        if (stream) stream.end();
      } catch {
        /* 关不掉也不影响退出 */
      }
    },
  };
}

// ── 体检（只挑会让人起不来的几项）────────────────────────────
async function preflight(opts) {
  const rows = [];
  const add = (name, level, detail) => rows.push({ name, level, detail });

  const major = Number(process.versions.node.split('.')[0]);
  add(
    'node',
    major >= 24 ? 'ok' : 'fail',
    'v' + process.versions.node + (process.versions.electron
      ? t('（Electron 宿主：必须用真 node 跑，设 AP_NODE）', ' (Electron host — run with a real node, set AP_NODE)')
      : ''),
  );

  const pick = await pickPort(opts.port, opts.host);
  const moved = pick.skipped.length;
  add(
    t('端口', 'port'),
    pick.port === 0 ? 'fail' : moved ? 'warn' : 'ok',
    pick.port === 0
      ? t(opts.port + ' 起连续 ' + moved + ' 个都被占用', 'ports ' + opts.port + ' onward are all in use (' + moved + ')')
      : pick.port + (moved
        ? t(' · ' + opts.port + ' 起有 ' + moved + ' 个被占用，会改用这个', ' · ' + moved + ' port(s) from ' + opts.port + ' in use — this one will be used')
        : t(' 空闲', ' free')),
  );

  let plans = 0;
  try {
    plans = fs.readdirSync(PLANS_DIR).filter((n) => n.endsWith('.json')).length;
  } catch {
    plans = 0;
  }
  add(t('计划', 'plans'), plans ? 'ok' : 'warn', plans + t(' 个 · ', ' plan(s) · ') + PLANS_DIR);

  // 探活必须有界，而且必须**把请求掐掉**：只 Promise.race 一个 3 秒的定时器是不够的，
  // 底层 socket 会活到全局超时（默认 60 秒），事件循环被它吊着 —— 命令看起来干完了，
  // 进程却要 60 秒后才退出（CI 上整个测试因此超时，本地因为节点在同一局域网里看不出来）。
  const client = clientFromEnv({ timeoutMs: int('CONSOLE_GW_HEALTH_MS', 2000) });
  let health = null;
  try {
    health = await Promise.race([
      client.health(),
      sleep(3000).then(() => {
        throw new Error('timeout');
      }),
    ]);
  } catch {
    health = null;
  }
  add(
    t('节点', 'node'),
    health ? 'ok' : 'warn',
    client.url + (health
      ? ' · ' + (health.version ? 'v' + health.version + ' · ' : '') + (health.workers === undefined ? '?' : health.workers) + t(' worker', ' worker')
      : t(' · 不可达（本地计划照常跑，远程任务会等）', ' · unreachable (local plans still run, remote tasks will wait)')),
  );

  return { rows, pick };
}

async function cmdCheck(opts) {
  const { rows, pick } = await preflight(opts);
  const fails = rows.filter((r) => r.level === 'fail').length;
  if (opts.json) {
    // port 是「真的会用哪个」，requested 才是命令行给的那个：被占用时会换端口，
    // 只报 requested 的机器消费方会以为服务在它上面。
    console.log(JSON.stringify({ ok: fails === 0, rows, port: pick.port, requested: opts.port, host: opts.host }, null, 2));
    return fails ? 1 : 0;
  }
  console.log('');
  for (const r of rows) console.log('  ' + SIG[r.level] + ' ' + pad(r.name, 10) + r.detail);
  console.log('');
  console.log(fails ? t('start: ' + fails + ' 项会挡住启动', 'start: ' + fails + ' problem(s) would block startup') : t('start: 可以启动', 'start: ready to start'));
  console.log('');
  return fails ? 1 : 0;
}

/** 起一个计划：走控制台的 HTTP 接口，不自己 spawn（那是控制台的事）。 */
async function startPlan(base, token, name) {
  const list = await fetchJson(apiUrl(base, 'api/plans', token), 3);
  if (!list.ok) {
    console.error(t('start: 读不到计划列表（HTTP ' + list.status + '）', 'start: cannot read the plan list (HTTP ' + list.status + ')'));
    return 1;
  }
  const plans = (list.body && list.body.plans) || [];
  const hit = plans.find((p) => p.id === name || p.name === name || path.basename(String(p.file || ''), '.json') === name);
  if (!hit) {
    console.error(t('start: 找不到计划 ' + name + '；可用: ', 'start: no such plan ' + name + '; available: ') + plans.map((p) => p.id).join(', '));
    return 1;
  }
  const res = await fetchJson(apiUrl(base, 'api/plan/' + encodeURIComponent(hit.id) + '/run', token), 1, { method: 'POST' });
  const body = (res.body && (res.body.pid ? res.body : res.body.error ? res.body : null)) || {};
  if (!res.ok) {
    console.error(t('start: 起不来 ' + hit.id + '：', 'start: could not start ' + hit.id + ': ') + JSON.stringify(res.body));
    return 1;
  }
  console.log(t('  已启动 ' + hit.id + (body.pid ? '（pid ' + body.pid + '）' : '') + ' —— 进度看界面，或 ap watch ' + hit.id,
    '  started ' + hit.id + (body.pid ? ' (pid ' + body.pid + ')' : '') + ' — follow it in the UI, or ap watch ' + hit.id));
  return 0;
}

// ── 收尾 ─────────────────────────────────────────────────
/**
 * 关控制台并退出。
 *
 * 不在 close 完成的当下就 `process.exit()`：那一刻可能还有 keep-alive 连接
 * 或 stdout 在收尾，Windows 上会在 libuv 里撞上「async handle 已在关闭」的断言
 * （退出码 0xC0000409）。只要响应头稍有变化就会稳定复现，所以这里改成：
 *   - close 完成后先设 exitCode，把收尾交给事件循环自己排空；
 *   - 同时留一个**被引用**的看门狗：万一还有不肯结束的句柄，5 秒后强制退出。
 * 正常情况下进程在收尾后自己退出，看门狗根本不触发。
 */
function shutdown(app, code, closeLog) {
  let exited = false;
  const done = (hardExit) => {
    if (exited) return;
    exited = true;
    if (closeLog) closeLog();
    if (hardExit) process.exit(code);
    else process.exitCode = code;
  };
  const guard = setTimeout(() => done(true), 5000);
  const settle = () => {
    clearTimeout(guard);
    done(false);
  };
  try {
    Promise.resolve(app.close()).then(settle, settle);
  } catch {
    settle();
  }
}

// ── 启动 ─────────────────────────────────────────────────
async function run(opts) {
  const pick = await pickPort(opts.port, opts.host);
  if (!pick.port) {
    console.error(t(
      'start: ' + opts.port + ' 起连续 ' + PORT_SPAN + ' 个端口都被占用，用 --port 换一个起点',
      'start: ' + PORT_SPAN + ' ports from ' + opts.port + ' are all in use — pass --port'));
    return 1;
  }
  if (pick.skipped.length) {
    const first = pick.skipped[0];
    console.log(t(
      '! ' + first.port + ' 已被占用' + (first.owner ? '（' + first.owner + '）' : '') + '，改用 ' + pick.port,
      '! ' + first.port + ' is taken' + (first.owner ? ' (' + first.owner + ')' : '') + ', using ' + pick.port));
  }

  let closeLogEarly = null;
  const logFile = path.join(LOG_DIR, 'start-' + stamp() + '.log');
  const { log, close: closeLog } = makeLogger(logFile);
  closeLogEarly = closeLog;
  log.info('starting console', { port: pick.port, host: opts.host, allow_run: opts.allowRun, log: logFile });

  let app = null;
  let closing = false;

  // 信号要早挂：Ctrl+C 落在「起服务到打印完」这段时间里也该干净收尾，
  // 否则进程直接死在信号上，端口和日志都留在半路。
  const bye = (sig) => {
    if (closing) {
      console.error(t('\nstart: 强制退出', '\nstart: forcing exit'));
      process.exit(1);
    }
    closing = true;
    if (app) {
      console.log(t('\n  ' + sig + ' —— 正在关闭控制台…', '\n  ' + sig + ' — closing the console…'));
      shutdown(app, 0, closeLogEarly);
    } else {
      console.log(t('\n  ' + sig + ' —— 还没起完，直接退出', '\n  ' + sig + ' — not started yet, exiting'));
      if (closeLogEarly) closeLogEarly();
      process.exit(0);
    }
  };
  process.on('SIGINT', () => bye('SIGINT'));
  process.on('SIGTERM', () => bye('SIGTERM'));

  try {
    app = await startConsole({
      host: opts.host,
      port: pick.port,
      // undefined = 交给 startConsole 按监听地址决定；false = 用户明确要求只读。
      allowRun: opts.allowRun ? undefined : false,
      log,
    });
  } catch (err) {
    const msg = String((err && err.message) || err);
    console.error(t('start: 控制台起不来：' + msg, 'start: the console failed to start: ' + msg));
    closeLog();
    return 1;
  }

  const base = 'http://' + (opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host) + ':' + app.port + '/';
  const token = opts.token;
  const meta = await fetchJson(apiUrl(base, 'api/meta', token), 20);
  if (!meta.ok) {
    console.error(t(
      'start: 控制台已监听 ' + app.port + '，但 /api/meta 没有正常返回：' + JSON.stringify(meta.body),
      'start: the console is listening on ' + app.port + ' but /api/meta is not answering: ' + JSON.stringify(meta.body)));
    shutdown(app, 1, closeLog);
    return 1;
  }

  const info = meta.body;
  const allowRun = info.allow_run !== false;
  console.log('');
  console.log('  ' + t('控制台已就绪 · ' + VERSION, 'console ready · ' + VERSION));
  console.log('');
  console.log('  ' + pad(t('地址', 'url'), 8) + base);
  console.log('  ' + pad(t('数据', 'state'), 8) + info.state_dir);
  console.log('  ' + pad(t('计划', 'plans'), 8) + (info.plan_count || 0) + t(' 个 · ', ' · ') + info.plans_dir + (info.invalid_count ? t(' · ' + info.invalid_count + ' 个不合法', ' · ' + info.invalid_count + ' invalid') : ''));
  console.log('  ' + pad(t('节点', 'node'), 8) + info.node);
  console.log('  ' + pad(t('运行', 'run'), 8) + (allowRun
    ? t('启用（界面上的 Run / Stop 可用）', 'enabled (Run / Stop in the UI work)')
    : t('只读（--no-run，或监听了非回环地址）', 'read-only (--no-run, or listening on a non-loopback address)')));
  console.log('  ' + pad(t('日志', 'log'), 8) + logFile);
  console.log('');

  if (opts.open) {
    if (openBrowser(base)) console.log('  ' + t('已打开浏览器；没有自动打开就手点上面的地址。', 'opened a browser; if nothing happened, click the url above.'));
    else console.log('  ' + t('这台机器没有可用的浏览器，手点上面的地址。', 'no browser launcher here — open the url above yourself.'));
    console.log('');
  }

  let code = 0;
  if (opts.plan) {
    code = await startPlan(base, token, opts.plan);
    if (code) {
      shutdown(app, code, closeLog);
      return code;
    }
  }

  // Ctrl+C 两次才是真的不耐烦：第一次收拾干净，第二次直接走（见上面的 bye）。
  console.log(t('  Ctrl+C 停止。', '  Ctrl+C to stop.'));
  console.log('');
  // 监听中的 server 自己撑着事件循环；这里只是不主动返回。
  await new Promise(() => {});
  return code;
}

// ── 入口 ─────────────────────────────────────────────────
const USAGE = () => {
  console.log('');
  console.log('  ' + t('ap start ' + VERSION + ' —— 一键启动控制台：选端口、等就绪、开浏览器', 'ap start ' + VERSION + ' — start the console: pick a port, wait until it answers, open a browser'));
  console.log('');
  console.log('  ' + t('用法: node bin/start.mjs [选项] [计划名]', 'usage: node bin/start.mjs [options] [plan]'));
  console.log('');
  console.log('  ' + t('选项', 'options'));
  const rows = [
    ['--port <n>', t('监听端口，被占用就往后找（默认 8790）', 'listen port; moves on when taken (default 8790)')],
    ['--host <h>', t('监听地址；非回环地址会自动只读（默认 127.0.0.1）', 'listen address; a non-loopback one is read-only (default 127.0.0.1)')],
    ['--no-open', t('不自动打开浏览器', 'do not open a browser')],
    ['--no-run', t('只读：界面上的 Run / Stop 关掉', 'read-only: disable Run / Stop in the UI')],
    ['--check', t('只体检不起服务（--json 给机器读）', 'preflight only, do not serve (--json for machines)')],
    ['--lang zh|en', t('输出语言（也可 AP_LANG）', 'output language (or AP_LANG)')],
    ['-h, --help', t('这份帮助', 'this help')],
  ];
  const w = Math.max(...rows.map(([k]) => dw(k))) + 2;
  for (const [k, d] of rows) console.log('    ' + pad(k, w) + d);
  console.log('');
  console.log('  ' + t('计划名', 'plan'));
  console.log('    ' + t('给了就启动后立刻跑它（等价于在界面上点 Run）', 'when given, the plan is started right after the console is ready (same as clicking Run)'));
  console.log('');
  console.log(t('  Windows 双击 start.cmd；macOS / Linux 用 ./start.sh。完整说明见 docs/CLI.md。',
    '  Windows: double-click start.cmd; macOS / Linux: ./start.sh. Full reference: docs/CLI.en.md'));
  console.log('');
  return 0;
};

async function main(argv) {
  const LANG_PICK = stripLangArgs(argv);
  setLang(pickLang({ explicit: LANG_PICK.lang, argv: LANG_PICK.argv }));
  process.env.AP_LANG = getLang();

  // --port / --host / --run 是取值开关，其余是布尔开关：不点名的话
  // 「ap start --no-run demo」会解析成 --no-run=demo，demo 就消失了。
  const args = parseArgs(LANG_PICK.argv.filter((x) => x !== '-h'), { values: ['port', 'host', 'run'] });
  if (args.has('help') || LANG_PICK.argv.includes('-h')) return USAGE();

  // Electron 宿主里 process.execPath 是 DSH 自己：控制台用它 spawn 编排器会去跑 .mjs 失败。
  if (process.versions.electron) {
    console.error(t(
      'start: 现在跑在 Electron 宿主里，无法起编排器。用真 node 执行：AP_NODE=<node 路径> node bin/start.mjs',
      'start: this is the Electron host and it cannot spawn the orchestrator. Run with a real node: AP_NODE=<path to node> node bin/start.mjs'));
    return 1;
  }

  const hostFlag = args.get('host');
  const runFlag = args.get('run');
  const rawPort = args.get('port');
  // num() 遇到非数字会静默回退到默认值 —— 那等于把「ap start --port abc」当成 8790 起服务。
  // 端口写错必须当场说清，所以这里先看原始字符串。
  if (rawPort !== undefined && rawPort !== true && !/^[0-9]+$/.test(String(rawPort))) {
    console.error(t('start: --port 要是 1-65535 的整数', 'start: --port must be an integer in 1-65535'));
    return 2;
  }
  const opts = {
    port: args.num('port', int('CONSOLE_PORT', 8790)),
    host: typeof hostFlag === 'string' ? hostFlag : str('CONSOLE_HOST', '127.0.0.1'),
    open: !args.has('no-open') && !args.has('check') && !process.env.AP_NO_OPEN,
    allowRun: !args.has('no-run'),
    json: args.has('json'),
    token: str('CONSOLE_TOKEN', ''),
    plan: args.positional[0] || (typeof runFlag === 'string' ? runFlag : null),
  };
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    console.error(t('start: --port 要是 1-65535 的整数', 'start: --port must be an integer in 1-65535'));
    return 2;
  }
  if (args.has('check')) return cmdCheck(opts);
  return run(opts);
}

main(process.argv.slice(2)).then((code) => {
  if (typeof code === 'number') process.exitCode = code;
}, (err) => {
  console.error(String((err && err.stack) || err));
  process.exitCode = 1;
});
