#!/usr/bin/env node
/**
 * Web 控制台 —— 控制面（L1）的观察与操作入口。
 *
 * 它做的事只有三件，全部围绕「一次并行运行」：
 *   1. 看   —— 计划、台账、任务状态、DAG、关键路径、产物、合并时间线
 *   2. 跑   —— 起一个编排器进程（就是 orchestrator.mjs run），把它的 stdout 变成日志流
 *   3. 拉   —— 把节点上的产物搬回本机（与 observe.mjs pull 共用一份实现）
 *
 * 三条硬约束（违反任何一条，这个文件就变成了「第二个控制面」）：
 *   - 不自己拼 SSE 帧：所有推送走 core/sse.mjs 的 sseStream 与 startStream 家族，
 *     帧格式只有一处实现，前端只需要认识一种流。
 *   - 不自己推进状态：任务状态只来自台账文件（编排器写的）和节点事件，
 *     控制台不发任何「我认为它完成了」的信号。
 *   - 不解析节点内部存储：与节点的全部交互走 GatewayClient 的 HTTP 接口。
 *
 * 安全：
 *   - 默认只监听 127.0.0.1；监听其他地址时自动关闭「运行/停止」（POST 有副作用）。
 *   - 静态文件与产物都过 resolveInside，节点给的路径一律当外部输入。
 *   - 可选 CONSOLE_TOKEN，设了之后 /api/* 需要 ?token= 或 X-Console-Token。
 *
 * 用法：
 *   node orchestrator/console/server.mjs [--port 8790] [--host 127.0.0.1] [--no-run]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { serve, HttpError } from '../../core/http.mjs';
import { sseStream } from '../../core/sse.mjs';
import { STATE_DIR, PLANS_DIR, ARTIFACT_DIR, REPO } from '../../core/paths.mjs';
import { loadPlan, TERMINAL_STATUS, criticalPath, elapsedMs, runStats } from '../../core/plan.mjs';
import { readLedgerFile } from '../../core/ledger.mjs';
import { clientFromEnv } from '../../core/gateway-client.mjs';
import { str, int, bool } from '../../core/config.mjs';
import { anyMatches } from '../../core/secure-compare.mjs';
import { createLogger } from '../../core/log.mjs';
import { describePort } from '../../core/ports.mjs';
import { parseArgs } from '../../core/args.mjs';
import { t, pickLang, setLang, stripLangArgs } from '../../core/i18n.mjs';
import * as proto from '../../protocol/semantic.mjs';
import { connectEvents } from '../events.mjs';
import { artifactRoot, listPulled, pullArtifacts, resolveInside } from '../artifact-pull.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.join(HERE, 'static');
const ORCHESTRATOR_PATH = path.join(REPO, 'orchestrator', 'orchestrator.mjs');

const MIME = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

const TEXT_EXT = new Set(['txt', 'md', 'json', 'log', 'csv', 'yml', 'yaml', 'js', 'mjs', 'cjs', 'ts', 'css', 'html', 'xml', 'sh', 'py', 'toml', 'ini']);

function isLoopback(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function clampText(s, n = 4000) {
  const t = String(s === undefined || s === null ? '' : s);
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/**
 * 建一个控制台实例（不监听端口，方便测试直接调 handler）。
 * opts.stateDir/plansDir/artifactDir 都能改，测试用临时目录。
 */
export function createConsole(opts = {}) {
  const stateDir = opts.stateDir || STATE_DIR;
  const plansDir = opts.plansDir || PLANS_DIR;
  const artifactDir = opts.artifactDir || ARTIFACT_DIR;
  const log = opts.log || createLogger('console');
  const token = opts.token !== undefined ? opts.token : str('CONSOLE_TOKEN', '');
  const allowRun = opts.allowRun !== undefined ? opts.allowRun : bool('CONSOLE_ALLOW_RUN', true);
  const gw = opts.gateway || clientFromEnv({ timeoutMs: int('CONSOLE_GW_TIMEOUT_MS', 5000) });
  // 探活单独一个更短的上限：/api/plans 每条都要问一次节点，节点不在时
  // 用 5 秒的全局超时会把「计划列表」也拖到 5 秒（界面表现是列表转圈）。
  // 探活 2 秒足够回答「在/不在」，慢的那一半不该由计划列表承担。
  const healthGw = opts.gateway || clientFromEnv({ timeoutMs: int('CONSOLE_GW_HEALTH_MS', 2000) });
  const watchMs = opts.watchMs !== undefined ? opts.watchMs : int('CONSOLE_WATCH_MS', 1000);
  const historyLimit = opts.historyLimit || 400;

  // ── 事件总线 ────────────────────────────────────────────────────────────
  // 只保存最近 historyLimit 条：控制台重启后前端会整页重取，
  // 历史太长的回放没有意义，反而会让重连变慢。
  const bus = { seq: 0, history: [] };
  bus.push = (ev) => {
    const rec = Object.assign({ seq: ++bus.seq, ts: Date.now() }, ev);
    bus.history.push(rec);
    if (bus.history.length > historyLimit) bus.history.shift();
    for (const fn of bus.listeners) {
      try {
        fn(rec);
      } catch (err) {
        log.debug('listener failed: ' + String((err && err.message) || err));
      }
    }
    return rec;
  };
  bus.listeners = new Set();

  // ── 日志（编排器 stdout + 拉产物的进度）─────────────────────────────────
  const logs = new Map();
  function logFor(id) {
    let s = logs.get(id);
    if (!s) {
      s = { seq: 0, lines: [] };
      logs.set(id, s);
    }
    return s;
  }
  function pushLog(id, text, stream = 'out') {
    const s = logFor(id);
    const line = { seq: ++s.seq, ts: Date.now(), stream, text: clampText(text, 4000) };
    s.lines.push(line);
    if (s.lines.length > 1500) s.lines.shift();
    bus.push({ type: 'log', plan_id: id, line });
    return line;
  }

  // ── 计划索引 ────────────────────────────────────────────────────────────
  // 计划文件是人的输入，随时会被改；按 mtime 缓存，改了就重读。
  let plans = new Map();
  let plansInvalid = [];
  let plansAt = 0;

  function loadPlans(force = false) {
    const now = Date.now();
    if (!force && now - plansAt < 400) return;
    plansAt = now;
    let names = [];
    try {
      names = fs.readdirSync(plansDir).filter((n) => n.endsWith('.json')).sort();
    } catch {
      names = [];
    }
    const next = new Map();
    const invalid = [];
    // 先把上一轮的条目按文件索引起来：循环里再对每个名字扫一遍 plans.values()
    // 是 O(n²)，计划数量一多，每次刷新都在做无谓的二次遍历。
    const byFile = new Map();
    for (const p of plans.values()) byFile.set(p.file, p);
    for (const name of names) {
      const file = path.join(plansDir, name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const known = byFile.get(file);
      if (known && known.mtimeMs === st.mtimeMs) {
        next.set(known.id, known);
        continue;
      }
      const loaded = loadPlan(file, { parse: proto.parse });
      if (!loaded.ok) {
        // 结构合法不等于可执行：环与悬空依赖 schema 管不到（stage==='graph'）。
        // 控制台把「运行」摆在用户面前，必须先自己拒掉，不能等编排器启动后死锁。
        const entry = { id: loaded.id, file, name, mtimeMs: st.mtimeMs, invalid: loaded.errors.slice(0, 6), tasks: [] };
        next.set(loaded.id, entry);
        invalid.push({ id: loaded.id, file, errors: entry.invalid });
        continue;
      }
      next.set(loaded.id, {
        id: loaded.id,
        file,
        name,
        mtimeMs: st.mtimeMs,
        invalid: null,
        doc: loaded.plan,
        tasks: loaded.tasks,
        max_concurrency: loaded.plan.max_concurrency || 4,
        max_runtime_s: loaded.plan.max_runtime_s || null,
        retry_on_validation: !!loaded.plan.retry_on_validation,
      });
    }
    plans = next;
    plansInvalid = invalid;
  }

  function planOr404(id) {
    loadPlans();
    const entry = plans.get(id);
    if (!entry) throw new HttpError(404, { error: 'unknown_plan', plan_id: id });
    return entry;
  }

  // ── 台账 ────────────────────────────────────────────────────────────────
  function ledgerPath(id) {
    return path.join(stateDir, id + '.json');
  }

  // 台账缓存：一个计划一个 JSON 文件。watch 每秒 stat 一遍，/api/plans 又要为
  // 每个计划各读一次；mtime + size 没变就不必重新读盘、重新 parse。
  // 只缓存「读出来的快照」，不缓存写入——台账归编排器所有，控制台只读。
  const ledgerCache = new Map();
  function readLedger(id) {
    const file = ledgerPath(id);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      ledgerCache.delete(id);
      return readLedgerFile(stateDir, id);
    }
    const hit = ledgerCache.get(id);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = readLedgerFile(stateDir, id);
    ledgerCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  }

  function rowsOf(entry, ledger) {
    const st = (ledger && ledger.doc && ledger.doc.tasks) || {};
    return entry.tasks.map((t) => {
      const s = st[t.id] || {};
      return {
        id: t.id,
        prompt: t.prompt,
        depends_on: t.depends_on || [],
        runtime: t.runtime || 'auto',
        affinity: t.affinity || null,
        cwd: t.cwd || null,
        isolate: !!t.isolate,
        expect: t.expect || t.expect_regex || null,
        max_attempts: t.max_attempts || 3,
        timeout_s: t.timeout_s || null,
        status: s.status || 'pending',
        attempts: s.attempts || 0,
        executor: s.executor || null,
        started_at: s.started_at || null,
        finished_at: s.finished_at || null,
        elapsed_ms: elapsedMs(s),
        error: s.error || null,
        validation: s.validation || null,
        next_attempt_at: s.next_attempt_at || null,
        suspect_since: s.suspect_since || null,
        suspect_reason: s.suspect_reason || null,
        gateway_task_id: s.gateway_task_id || null,
        worktree: s.worktree || null,
        has_state: !!st[t.id],
      };
    });
  }

  function countsOf(rows) {
    const c = {};
    for (const r of rows) c[r.status] = (c[r.status] || 0) + 1;
    return c;
  }

  function summaryOf(entry) {
    const ledger = readLedger(entry.id);
    const rows = rowsOf(entry, ledger);
    const counts = countsOf(rows);
    const total = rows.length;
    const done = counts.completed || 0;
    return {
      id: entry.id,
      file: entry.file,
      name: entry.name,
      tasks: total,
      invalid: entry.invalid,
      max_concurrency: entry.max_concurrency || 4,
      counts,
      done,
      percent: total ? Math.round((done / total) * 100) : 0,
      has_state: ledger.exists,
      updated_at: ledger.mtimeMs || null,
      running: !!(runs.get(entry.id) && runs.get(entry.id).exit === null),
    };
  }

  function detailOf(entry) {
    const ledger = readLedger(entry.id);
    const rows = rowsOf(entry, ledger);
    const counts = countsOf(rows);
    const total = rows.length;
    const state = { plan_id: entry.id, tasks: (ledger.doc && ledger.doc.tasks) || {} };
    const cp = criticalPath(entry.tasks, state);
    const stats = runStats(entry.tasks, state);
    const run = runs.get(entry.id);
    return {
      plan: {
        id: entry.id,
        file: entry.file,
        name: entry.name,
        max_concurrency: entry.max_concurrency || 4,
        max_runtime_s: entry.max_runtime_s,
        retry_on_validation: entry.retry_on_validation,
        tasks: total,
        invalid: entry.invalid,
      },
      tasks: rows,
      counts,
      progress: {
        total,
        done: counts.completed || 0,
        live: (counts.running || 0) + (counts.submitted || 0),
        awaiting: counts.verifying || 0,
        suspect: counts.suspect || 0,
        bad: (counts.failed || 0) + (counts.cancelled || 0) + (counts.orphaned || 0),
        orphaned: counts.orphaned || 0,
        percent: total ? Math.round(((counts.completed || 0) / total) * 100) : 0,
        final: total > 0 && rows.every((r) => TERMINAL_STATUS.has(r.status)),
      },
      stats: {
        wall_ms: stats.wall_ms,
        sum_ms: stats.sum_ms,
        speedup: Number(stats.speedup.toFixed(2)),
        slowest: stats.slowest.slice(0, 3),
        retries: stats.retries,
        retries_any: stats.retriesAny,
      },
      critical_path: { chain: cp.chain, len_ms: cp.len },
      diagnosis: {
        failures: stats.failures.map((f) => ({ id: f.id, error: clampText(f.s.error, 600) })),
        cancelled: stats.cancelled.map((c) => c.id),
        orphaned: stats.orphaned.map((o) => ({ id: o.id, error: clampText(o.s.error, 300) })),
        isolated: stats.isolated.map((x) => ({ id: x.id, branch: (x.s.worktree || {}).branch || null, path: (x.s.worktree || {}).path || null })),
        suspect: rows.filter((r) => r.status === 'suspect').map((r) => ({ id: r.id, reason: r.suspect_reason, since: r.suspect_since, gateway_task_id: r.gateway_task_id })),
      },
      ledger: { exists: ledger.exists, path: ledger.file, updated_at: ledger.mtimeMs || null },
      run: run
        ? { running: run.exit === null, pid: run.child ? run.child.pid : null, started_at: run.startedAt, exit: run.exit, ended_at: run.endedAt }
        : { running: false, pid: null, started_at: null, exit: null, ended_at: null },
    };
  }

  // ── 运行控制 ────────────────────────────────────────────────────────────
  const runs = new Map();

  function startRun(id) {
    if (!allowRun) {
      throw new HttpError(403, {
        error: 'run_disabled',
        detail: '控制台只允许在回环地址上运行计划；CONSOLE_ALLOW_RUN=0 或监听非 127.0.0.1 时关闭',
      });
    }
    const entry = planOr404(id);
    if (entry.invalid || !entry.tasks.length) throw new HttpError(400, { error: 'plan_invalid', errors: entry.invalid });
    const prev = runs.get(id);
    if (prev && prev.exit === null) throw new HttpError(409, { error: 'already_running', pid: prev.child.pid });

    logs.set(id, { seq: 0, lines: [] }); // 每轮清空：跨轮日志混在一起最难读
    const child = spawn(process.execPath, [ORCHESTRATOR_PATH, 'run', entry.file, '--state', stateDir], {
      cwd: REPO,
      env: Object.assign({}, process.env, { FORCE_COLOR: '0', NO_COLOR: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rec = { id, child, startedAt: Date.now(), endedAt: null, exit: null };
    runs.set(id, rec);

    // 分块读不能直接 split：一个 chunk 可能是半行，切开会把 JSON 日志劈成两半。
    const pipe = (stream, name) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r+$/, '');
          buf = buf.slice(i + 1);
          if (line.trim()) pushLog(id, line, name);
        }
      });
      stream.on('end', () => {
        if (buf.trim()) pushLog(id, buf, name);
      });
    };
    pipe(child.stdout, 'out');
    pipe(child.stderr, 'err');

    child.on('error', (err) => {
      pushLog(id, 'spawn failed: ' + String((err && err.message) || err), 'err');
    });
    child.on('exit', (code, signal) => {
      rec.exit = { code, signal: signal || null };
      rec.endedAt = Date.now();
      pushLog(id, 'orchestrator exited (code=' + code + (signal ? ', signal=' + signal : '') + ')');
      bus.push({ type: 'run.end', plan_id: id, code, signal: signal || null, ran_ms: rec.endedAt - rec.startedAt });
      log.info('run finished', { plan_id: id, code, ran_ms: rec.endedAt - rec.startedAt });
    });

    bus.push({ type: 'run.start', plan_id: id, pid: child.pid, at: rec.startedAt });
    pushLog(id, '# orchestrator run ' + path.basename(entry.file) + ' (pid ' + child.pid + ')');
    log.info('run started', { plan_id: id, pid: child.pid, file: entry.file });
    return { ok: true, pid: child.pid, plan_id: id };
  }

  function stopRun(id) {
    const rec = runs.get(id);
    if (!rec || rec.exit !== null) throw new HttpError(409, { error: 'not_running', plan_id: id });
    rec.child.kill();
    pushLog(id, '# stop requested');
    return { ok: true, pid: rec.child.pid };
  }

  // ── 节点 ────────────────────────────────────────────────────────────────
  let healthCache = { at: 0, value: null };
  async function nodeInfo(force = false) {
    const now = Date.now();
    if (!force && healthCache.value && now - healthCache.at < 2000) return healthCache.value;
    let health = null;
    let error = null;
    try {
      health = await healthGw.health();
    } catch (err) {
      error = String((err && err.message) || err);
    }
    const value = { url: gw.url, ok: !error, error, health, events: busEvents ? busEvents.state() : null, at: now };
    healthCache = { at: now, value };
    return value;
  }

  // ── 时间线 ──────────────────────────────────────────────────────────────
  // 本地台账的时间戳 + 节点事件合并，按时间排序。窗口取本次运行的窗口，
  // 否则节点上上一轮的事件会混进来（表现为 +12m41s 这种离谱偏移）。
  async function buildTimeline(entry) {
    const ledger = readLedger(entry.id);
    const rows = rowsOf(entry, ledger);
    const events = [];
    const push = (ts, src, id, what, detail) => {
      if (ts) events.push({ ts, src, id, what, detail: clampText(detail, 300) });
    };
    const stamps = rows.flatMap((r) => [r.started_at, r.finished_at].filter(Boolean));
    const winFrom = stamps.length ? Math.min(...stamps) - 2000 : 0;
    const winTo = stamps.length ? Math.max(...stamps) + 5000 : Number.MAX_SAFE_INTEGER;

    for (const r of rows) {
      if (r.started_at) push(r.started_at, 'local', r.id, 'start', 'attempt ' + r.attempts + ' on ' + (r.executor || '?'));
      if (r.finished_at) push(r.finished_at, 'local', r.id, r.status, r.validation || r.error || '');
      if (r.status === 'suspect' && r.suspect_since) push(r.suspect_since, 'local', r.id, 'suspect', r.suspect_reason || 'no contact');
    }

    const gids = rows.filter((r) => r.gateway_task_id);
    const nodeErrors = [];
    const queue = gids.slice();
    const worker = async () => {
      while (queue.length) {
        const r = queue.shift();
        let logs;
        try {
          logs = await gw.getLogs(r.gateway_task_id, 500);
        } catch (err) {
          nodeErrors.push({ task_id: r.id, error: clampText((err && err.message) || err, 200) });
          continue;
        }
        for (const ev of logs.events || []) {
          const ts = ev.ts * 1000;
          if (ts < winFrom || ts > winTo) continue;
          push(ts, 'mac', r.id, ev.type, JSON.stringify(ev.payload === undefined ? '' : ev.payload));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    events.sort((a, b) => a.ts - b.ts);
    for (let i = 1; i < events.length; i++) events[i].dt = events[i].ts - events[i - 1].ts;
    return { plan_id: entry.id, events, node_errors: nodeErrors, window: { from: winFrom, to: winTo === Number.MAX_SAFE_INTEGER ? null : winTo } };
  }

  // ── 静态文件 ────────────────────────────────────────────────────────────
  // no-store 是给浏览器的（改完刷新就要看到），服务端仍可按 mtime + size
  // 命中内存副本：否则每次刷新都同步重读 app.js（上千行）。
  const staticCache = new Map();

  function sendStatic(ctx, rel) {
    const file = resolveInside(STATIC_DIR, rel);
    if (!file) throw new HttpError(404, { error: 'not_found', path: rel });
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new HttpError(404, { error: 'not_found', path: rel });
    }
    if (!st.isFile()) throw new HttpError(404, { error: 'not_found', path: rel });
    const ext = path.extname(file).slice(1).toLowerCase();
    let cached = staticCache.get(file);
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      cached = { mtimeMs: st.mtimeMs, size: st.size, body: fs.readFileSync(file) };
      staticCache.set(file, cached);
    }
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 没有构建步骤：改完刷新就该看到，缓存只会让人以为改错了。
      'Cache-Control': 'no-store',
    };
    // HTML 走一份最紧的 CSP：脚本只允许同源文件（前端零依赖、无内联脚本），
    // 样式允许内联（骨架用 style 属性写列宽）。其余资源只认同源。
    if (ext === 'html') {
      headers['Content-Security-Policy'] =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
      headers['X-Frame-Options'] = 'DENY';
    }
    ctx.bytes(200, cached.body, headers);
  }

  // ── 路由 ────────────────────────────────────────────────────────────────
  function authOk(ctx) {
    if (!token) return true;
    // 恒定时间比较：token 的正确长度与前缀不应从响应耗时里读出来。
    return anyMatches([ctx.query.get('token'), ctx.req.headers['x-console-token']], token);
  }

  async function handler(ctx) {
    const p = ctx.path;
    const method = ctx.method || 'GET';

    if (p === '/' || p === '/index.html') return sendStatic(ctx, 'index.html');
    if (p.startsWith('/static/')) return sendStatic(ctx, p.slice('/static/'.length));

    if (!p.startsWith('/api/')) throw new HttpError(404, { error: 'not_found', path: p });
    if (!authOk(ctx)) throw new HttpError(401, { error: 'unauthorized' });

    if (p === '/api/meta') {
      loadPlans(true);
      return ctx.send(200, {
        name: 'agent-platform console',
        protocol: proto.PROTOCOL_VERSION,
        state_dir: stateDir,
        plans_dir: plansDir,
        artifact_dir: artifactDir,
        allow_run: allowRun,
        node: gw.url,
        plan_count: [...plans.values()].filter((x) => !x.invalid).length,
        invalid_count: plansInvalid.length,
        now: Date.now(),
      });
    }

    if (p === '/api/plans') {
      loadPlans();
      // 无效计划只走 invalid 通道：把它们混进 plans，前端会渲染出点不动的行。
      const list = [...plans.values()].filter((x) => !x.invalid).map(summaryOf).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0) || a.id.localeCompare(b.id));
      return ctx.send(200, {
        plans: list,
        invalid: plansInvalid,
        node: await nodeInfo(),
        counts: { plans: list.length, with_state: list.filter((x) => x.has_state).length, running: list.filter((x) => x.running).length },
      });
    }

    if (p === '/api/node') {
      const node = await nodeInfo(true);
      if (node.ok) {
        const [workers, tasks] = await Promise.all([
          gw.listWorkers().catch((err) => ({ error: String((err && err.message) || err) })),
          gw.listTasks().catch((err) => ({ error: String((err && err.message) || err) })),
        ]);
        return ctx.send(200, Object.assign({}, node, { workers, tasks }));
      }
      return ctx.send(200, node);
    }

    if (p === '/api/stream') {
      const since = Number(ctx.query.get('since') || 0) || 0;
      // 先订阅再回放由 sseStream 保证（见 core/sse.mjs 的注释）。
      await sseStream(ctx, {
        since,
        replay: (n) => bus.history.filter((ev) => ev.seq > n),
        subscribe: (fn) => {
          bus.listeners.add(fn);
          return () => bus.listeners.delete(fn);
        },
        hello: { server: 'console', protocol: proto.PROTOCOL_VERSION, since, at: Date.now() },
      });
      return;
    }

    const m = p.match(/^\/api\/plan\/([^/]+)(?:\/([a-z-]+))?$/);
    if (!m) throw new HttpError(404, { error: 'not_found', path: p });
    const id = decodeURIComponent(m[1]);
    const action = m[2] || '';
    const entry = planOr404(id);

    if (!action && method === 'GET') return ctx.send(200, detailOf(entry));

    if (action === 'log' && method === 'GET') {
      const since = Number(ctx.query.get('since') || 0) || 0;
      const s = logs.get(id);
      const rec = runs.get(id);
      return ctx.send(200, {
        plan_id: id,
        lines: s ? s.lines.filter((l) => l.seq > since) : [],
        last_seq: s ? s.seq : 0,
        running: !!(rec && rec.exit === null),
        exit: rec ? rec.exit : null,
      });
    }

    if (action === 'timeline' && method === 'GET') {
      return ctx.send(200, await buildTimeline(entry));
    }

    if (action === 'artifacts' && method === 'GET') {
      const root = artifactRoot(artifactDir, id);
      return ctx.send(200, { plan_id: id, root, files: listPulled(root) });
    }

    if (action === 'artifact' && method === 'GET') {
      const rel = ctx.query.get('path') || '';
      const root = artifactRoot(artifactDir, id);
      const file = resolveInside(root, rel);
      if (!file) throw new HttpError(400, { error: 'bad_path', path: rel });
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        throw new HttpError(404, { error: 'not_found', path: rel });
      }
      if (!st.isFile()) throw new HttpError(404, { error: 'not_found', path: rel });
      const ext = path.extname(file).slice(1).toLowerCase();
      const buf = fs.readFileSync(file);
      if (TEXT_EXT.has(ext) && buf.length <= 2 * 1024 * 1024) {
        ctx.bytes(200, buf, { 'Content-Type': MIME[ext] || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return;
      }
      ctx.bytes(200, buf, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + path.basename(file).replace(/"/g, '') + '"',
        'Cache-Control': 'no-store',
      });
      return;
    }

    if (action === 'run' && method === 'POST') return ctx.send(200, startRun(id));
    if (action === 'stop' && method === 'POST') return ctx.send(200, stopRun(id));

    if (action === 'pull' && method === 'POST') {
      const body = await ctx.json().catch(() => ({}));
      const ledger = readLedger(id);
      const res = await pullArtifacts({
        gw,
        planId: id,
        tasks: entry.tasks,
        state: ledger.doc || { tasks: {} },
        outRoot: artifactRoot(artifactDir, id),
        force: !!body.force,
        log: (kind, text) => pushLog(id, '[' + kind + '] ' + text),
      });
      bus.push({ type: 'artifacts', plan_id: id, pulled: res.pulled.length, bytes: res.bytes });
      return ctx.send(200, { plan_id: id, root: res.root, pulled: res.pulled.length, skipped: res.skipped.length, missing: res.missing, bytes: res.bytes });
    }

    throw new HttpError(405, { error: 'method_not_allowed', path: p, method });
  }

  // ── 后台：台账变化 / 节点事件 / 心跳 ────────────────────────────────────
  const timers = [];
  const stateSig = new Map();
  let plansPushAt = 0;

  function pushPlansHint() {
    const now = Date.now();
    if (now - plansPushAt < 1200) return;
    plansPushAt = now;
    bus.push({ type: 'plans' });
  }

  function watchState() {
    loadPlans();
    let changed = false;
    for (const entry of plans.values()) {
      let sig = 'none';
      try {
        const st = fs.statSync(ledgerPath(entry.id));
        sig = st.mtimeMs + ':' + st.size;
      } catch {
        sig = 'none';
      }
      if (stateSig.has(entry.id) && stateSig.get(entry.id) !== sig) {
        changed = true;
        bus.push({ type: 'ledger', plan_id: entry.id, sig });
      }
      stateSig.set(entry.id, sig);
    }
    if (changed) pushPlansHint();
  }

  const busEvents = opts.connectEvents === false ? null : connectEvents(gw, {
    onEvent: (ev) => {
      bus.push({
        type: 'node',
        node_event: ev.event,
        task_id: (ev.data && ev.data.task_id) || null,
        node_seq: Number(ev.id) || null,
      });
      pushPlansHint();
    },
    onOpen: () => {
      bus.push({ type: 'node.status', connected: true });
      pushPlansHint();
    },
    onDrop: () => bus.push({ type: 'node.status', connected: false }),
    log: (msg) => log.debug(msg),
  });

  if (opts.watch !== false) {
    if (busEvents) {
      timers.push(setInterval(watchState, watchMs));
      if (typeof timers[timers.length - 1].unref === 'function') timers[timers.length - 1].unref();
    }
    const hb = setInterval(() => bus.push({ type: 'health' }), int('CONSOLE_HEALTH_MS', 15000));
    if (typeof hb.unref === 'function') hb.unref();
    timers.push(hb);
  }

  function close() {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    if (busEvents) busEvents.close();
    bus.listeners.clear();
    // 由控制台启动的编排器是它的子进程：控制台退出就不该留着一个
    // stdout 管道断了的孤儿在后台跑（节点上的执行不受影响，能自己跑完）。
    for (const rec of runs.values()) {
      if (rec.exit === null && rec.child) {
        try {
          rec.child.kill();
        } catch {
          /* 已经退出了 */
        }
      }
    }
  }

  return {
    handler,
    close,
    bus,
    plans: () => plans,
    state: () => ({ runs: runs.size, plans: plans.size, listeners: bus.listeners.size, allowRun }),
    pushLog,
  };
}

/**
 * 起一个真的 HTTP 服务。返回 { server, port, close, console }。
 */
export async function startConsole(opts = {}) {
  const host = opts.host || str('CONSOLE_HOST', '127.0.0.1');
  const port = opts.port !== undefined ? opts.port : int('CONSOLE_PORT', 8790);
  const log = opts.log || createLogger('console');
  // allowRun 是「能不能从浏览器触发真跑」的开关，两个条件都要满足：
  // 环境/调用方没关掉，且监听地址是本机回环。后一条不能由调用方覆盖 ——
  // 绑到 0.0.0.0 时如果还允许 POST /run，同一个局域网里任何人都能替你在节点上跑命令。
  // （曾出过：CLI 把 --no-run 翻译成 allowRun:true 传进来，绕过了 isLoopback。）
  const allowedByOpts = opts.allowRun !== undefined ? opts.allowRun : bool('CONSOLE_ALLOW_RUN', true);
  const allowRun = allowedByOpts === true && isLoopback(host);
  const instance = createConsole(Object.assign({}, opts, { log, allowRun }));
  // serve() 自己就是 listen 完成后的 Promise，别在外面再包一层 once('listening')：
  // 端口被占用时那个 Promise 永远不 resolve，会把启动卡死而不是报错。
  const server = await serve({ host, port, name: 'console', log }, instance.handler);
  const url = 'http://' + host + ':' + server.port + '/';
  log.info('console listening', { url, allow_run: allowRun });
  return {
    server,
    port: server.port,
    url,
    console: instance,
    close() {
      instance.close();
      return server.close();
    },
  };
}

// ── CLI 入口 ──────────────────────────────────────────────────────────────
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  // 语言只影响 4 行启动提示；--lang 在这里摘掉，别让它落进 parseArgs。
  const LANG_PICK = stripLangArgs(process.argv.slice(2));
  setLang(pickLang({ explicit: LANG_PICK.lang, argv: LANG_PICK.argv }));
  process.env.AP_LANG = pickLang({ explicit: LANG_PICK.lang, argv: LANG_PICK.argv });
  const args = parseArgs(LANG_PICK.argv);
  const host = args.get('host', str('CONSOLE_HOST', '127.0.0.1'));
  const port = args.num('port', int('CONSOLE_PORT', 8790));
  let app;
  try {
    app = await startConsole({
      host,
      port,
      // 只表达「用户要求关掉」；要不要真开由 startConsole 按监听地址决定。
      allowRun: args.has('no-run') ? false : undefined,
    });
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      const owner = await describePort(port);
      console.error(t('console: 端口 ' + port + ' 已被占用' + (owner ? '（' + owner + '）' : ''), 'console: port ' + port + ' is in use' + (owner ? ' (' + owner + ')' : '')));
      console.error(t('console: 换一个端口：ap console --port 8791，或先停掉占用者', 'console: pick another port — ap console --port 8791 — or stop the process holding it'));
      process.exit(1);
    }
    throw err;
  }
  console.log('console  ' + app.url);
  console.log('  state  ' + STATE_DIR);
  console.log('  plans  ' + PLANS_DIR);
  console.log('  node   ' + clientFromEnv().url);
  // 说实话：开没开由实例的真实取值决定，不由命令行意图决定。
  console.log(
    app.console.state().allowRun === false
      ? t('  run    disabled (只读：--no-run 或监听了非回环地址)', '  run    disabled (read-only: --no-run, or listening on a non-loopback address)')
      : '  run    enabled (POST /api/plan/:id/run)',
  );
  const bye = () => {
    app.close();
    setTimeout(() => process.exit(0), 50);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
