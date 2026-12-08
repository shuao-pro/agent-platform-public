#!/usr/bin/env node
/**
 * 执行节点（Mac mini / 任意 POSIX 主机）—— 纯 Node，一个进程三个监听口。
 *
 *   8800  Agent API   （任务提交/查询/事件/产物，Token + IP 白名单）
 *   8767  直连执行口   （网线直连时用，只认 IP 白名单 + Bearer）
 *   8765  本机执行口   （只绑 127.0.0.1，由 tailscale serve 8443 暴露）
 *
 * 三个口共用一个进程、一个台账、一个 worker 池 —— 分成三个服务就是三套日志
 * 和生命周期，装/升级/排障都要三遍。
 *
 * 状态机、错误分类、事件 id 全部遵循 protocol/：节点只报告事实，
 * 「哪些错能重试」由协议层的 classifyError 决定，节点不自带名单。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve, HttpError } from '../../core/http.mjs';
import { createLogger } from '../../core/log.mjs';
import { csv, int, str } from '../../core/config.mjs';
import { AGENT_HOME, LOG_DIR, PROTOCOL_DIR, REPO, WORKSPACE_DIR } from '../../core/paths.mjs';
import { loadProtocol } from '../../core/protocol.mjs';
import { profileExists, profilesRoot } from '../../core/acp.mjs';
import { resolvePatch } from '../../core/agents.mjs';
import { sseStream } from '../../core/sse.mjs';
import { describeServerTls, serverTls } from '../../core/tls.mjs';
import { selfNode } from '../../core/nodes.mjs';
import { anyMatches } from '../../core/secure-compare.mjs';
import { CANCELLED, COMPLETED, FAILED, QUEUED, RUNNING, VERIFYING, Store, TERMINAL, now } from './store.mjs';
import { snapshotArtifacts } from './artifacts.mjs';
// worktree 的建/删/列只走 core/worktree.mjs：节点和控制面各自拼 git 命令，
// 迟早会在「用哪个 base 提交」「分支前缀叫什么都」上悄悄分叉。
import { createWorktree, removeWorktree } from '../../core/worktree.mjs';
import { receiveFile, uploadAllowed } from './upload.mjs';
import { runDshTask } from './runtime-acp.mjs';
import { runRaw, runShellTask } from './runtime-shell.mjs';
// CLI agent（codex / claude …）走同一个适配层：节点不需要为每个 CLI 各写一份
// 超时、取消、输出解析，那是控制面与本机共用的同一张声明表。
import { loadCliAgents, runCliAgent, isCliRuntime, cliAgentName } from '../../core/cli-agents.mjs';

const log = createLogger('agent');
const NODE_ID = str('DSH_NODE_ID', os.hostname().split('.')[0].toLowerCase());
const NODE_NAME = str('DSH_NODE_NAME', os.hostname());
const TOKEN = str('DSH_GATEWAY_TOKEN', str('DSH_AGENT_TOKEN', ''));
// 执行通道用独立令牌（v1 的 wirecmd/cmdserver 语义）；未配置时回落到网关令牌。
const BRIDGE_TOKEN = str('DSH_BRIDGE_TOKEN', TOKEN);
/**
 * 这台机器在 nodes.json 里的那一格（可选）。没有清单就全用环境变量，
 * 老部署一行都不用改；有清单时 bind/port/allow/证书都可以写在文件里，
 * 控制面和执行节点读同一份，不用两边各改一遍。
 */
let SELF = null;
try {
  SELF = selfNode();
} catch (e) {
  // 清单坏了要当场死：按默认值起一个「半配置」的节点，比不起来更难查。
  log.error('nodes.json 有问题', { detail: e.message });
  throw e;
}
const SELF_ENTRY = SELF ? SELF.entry : {};
const selfPath = (p) => (p ? (path.isAbsolute(p) ? p : path.resolve(SELF.dir, p)) : undefined);

/**
 * 白名单默认只放行本机。默认里钉一个具体地址，等于「出厂就信任某个局域网地址」
 * —— 换网段之后那台机器不存在，真控制面反而被 403。
 * 跨机必须显式放行，启动日志会把对方 IP 该填什么打出来。
 */
const ALLOW = new Set(csv('DSH_GATEWAY_ALLOW', SELF_ENTRY.allow || ['127.0.0.1', '::1']));
const BIND = str('DSH_GATEWAY_BIND', str('DSH_AGENT_BIND', SELF_ENTRY.bind || '0.0.0.0'));
const PORT = int('DSH_GATEWAY_PORT', int('DSH_AGENT_PORT', SELF_ENTRY.port || 8800));
const WIRE_PORT = int('DSH_WIRE_PORT', 8767);
const WIRE_ALLOW = new Set(csv('DSH_WIRE_ALLOW', SELF_ENTRY.allow || ['127.0.0.1', '::1']));
const CMD_PORT = int('DSH_CMD_PORT', 8765);
/**
 * 传输层加密。证书来自 DSH_TLS_CERT/DSH_TLS_KEY，或在 nodes.json 的
 * 本机条目里写 cert/key（相对路径按清单所在目录解释）。
 * 配了 DSH_TLS_REQUIRE=1 却没证书，serverTls 会直接抛 —— 不允许静默降级成明文。
 */
const TLS = serverTls({ cert: selfPath(SELF_ENTRY.cert), key: selfPath(SELF_ENTRY.key) });
const WORKERS = int('DSH_WORKERS', 2);
const DEFAULT_TIMEOUT = int('DSH_TIMEOUT', 1800);
// 部署上传（POST /upload）的大小上限与允许落盘的根目录。
// 执行口本来就能跑任意 shell，上传本身不提权；限死路径是为了不让「能跑命令」
// 顺手变成「能覆盖系统任意文件」——部署只该写进自己的安装目录或临时目录。
const UPLOAD_MAX = int('DSH_UPLOAD_MAX', 64 * 1024 * 1024);
const UPLOAD_ROOTS = [AGENT_HOME, '/tmp', '/private/tmp', path.join(os.homedir(), 'src')];
const STARTED_AT = now();
// 这个进程的身份。worker_id 带随机后缀而不是纯 pid：pid 会被复用，而
// 「上次那个 worker 的心跳」和「这次这个」是两条不同的记录。
const WORKER_ID = NODE_ID + ':' + crypto.randomUUID().replace(/-/g, '').slice(0, 8);

// 租约参数默认值，main() 会从 protocol/semantics.json 覆盖（两端读同一份）。
let LEASE_TTL_S = 60;
let HEARTBEAT_MS = 10000;
let SUSPECT_AFTER_MS = 45000;

let proto = null;
const store = new Store({ nodeId: NODE_ID, log });

/**
 * 租约数字只有一个来源：protocol/semantics.json 的 lease 段。
 * 环境变量只用来在排障时把间隔临时调小（比如验证心跳真的在续），
 * 不允许让两端各自记一个默认值 —— 那正是漂移的起点。
 */
function applyLeaseConfig() {
  let lease = null;
  try {
    lease = proto && proto.ok ? proto.mod.semantics().lease : null;
  } catch {
    lease = null;
  }
  LEASE_TTL_S = int('DSH_LEASE_TTL_S', Math.max(5, Math.round((lease ? lease.ttl_ms : 60000) / 1000)));
  HEARTBEAT_MS = int('DSH_HEARTBEAT_MS', lease ? lease.heartbeat_ms : 10000);
  SUSPECT_AFTER_MS = int('DSH_SUSPECT_AFTER_MS', lease ? lease.suspect_after_ms : 45000);
  return { ttl_s: LEASE_TTL_S, heartbeat_ms: HEARTBEAT_MS, suspect_after_ms: SUSPECT_AFTER_MS };
}
const cancelFlags = new Set();
const queue = [];
const waiters = [];

function ipOf(ctx) {
  const raw = ctx.ip || '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

// 两种鉴权头都接受：控制面 API 用 X-DSH-Token，执行通道沿用 v1 的 Authorization: Bearer。
function tokenOf(ctx) {
  const direct = ctx.req.headers['x-dsh-token'];
  if (direct) return String(direct);
  const auth = ctx.req.headers['authorization'];
  if (auth && /^Bearer\s+/i.test(auth)) return String(auth).replace(/^Bearer\s+/i, '').trim();
  return '';
}

function peerOk(ctx, allow, expected) {
  const ip = ipOf(ctx);
  if (!allow.has(ip)) throw new HttpError(403, { error: 'peer_not_allowed', ip });
  const wants = (Array.isArray(expected) ? expected : [expected === undefined ? TOKEN : expected]).filter(Boolean);
  if (!wants.length) return;
  // 恒定时间比较：执行口一旦放行就是任意 shell，token 不能靠响应耗时逐字节试出来。
  if (!anyMatches(tokenOf(ctx), wants)) throw new HttpError(401, { error: 'bad_token' });
}

function isCancelled(taskId) {
  return cancelFlags.has(taskId);
}

// ---------------------------------------------------------------- worker 池

function enqueue(taskId) {
  const waiter = waiters.shift();
  if (waiter) waiter(taskId);
  else queue.push(taskId);
}

function take() {
  const taskId = queue.shift();
  if (taskId) return Promise.resolve(taskId);
  return new Promise((resolve) => waiters.push(resolve));
}

async function runTask(taskId) {
  const task = store.fetchTask(taskId);
  if (!task || TERMINAL.includes(task.status)) return;
  const started = now();
  const executionId = crypto.randomUUID();
  store.updateTask(taskId, { status: RUNNING, started_at: started, execution_id: executionId });
  // 每次执行都重新铸造租约：token 换了才代表「执行换人了」。
  const leaseToken = store.startLease(taskId, LEASE_TTL_S);
  store.emit(taskId, 'task.started', {
    runtime: task.runtime,
    attempt: task.attempt,
    execution_id: executionId,
    lease_token: leaseToken,
    lease_ttl_s: LEASE_TTL_S,
  });

  let status = FAILED;
  let text = null;
  let error = 'unknown';
  // 跑了哪个目录、产物从哪个根扫，可能因为 worktree 而不同于 task.cwd。
  let workCtx = { cwd: task.cwd, artifactRoot: task.cwd, worktree: null };
  try {
    if (task.isolate) workCtx = setupWorktree(taskId, task);

    if (isCliRuntime(task.runtime)) {
      const r = await runCliAgent({
        name: cliAgentName(task.runtime),
        prompt: task.prompt,
        cwd: workCtx.cwd || WORKSPACE_DIR,
        model: task.model,
        timeoutS: Number(task.timeout_s) || DEFAULT_TIMEOUT,
        registry: loadCliAgents(),
      });
      store.emit(taskId, 'cli.exit', { code: r.code, agent: cliAgentName(task.runtime) });
      ({ status, text, error } = r);
    } else if (task.runtime === 'dsh_next') {
      ({ status, text, error } = await runDshTask({
        store,
        task: { ...task, cwd: workCtx.cwd },
        isCancelled,
        defaultTimeoutS: DEFAULT_TIMEOUT,
      }));
    } else if (task.runtime === 'shell') {
      const r = await runShellTask({ prompt: task.prompt, cwd: workCtx.cwd || WORKSPACE_DIR, timeoutS: Number(task.timeout_s) || DEFAULT_TIMEOUT });
      store.emit(taskId, 'shell.exit', { code: r.code });
      ({ status, text, error } = r);
    } else {
      error = 'unknown runtime: ' + task.runtime;
    }
  } catch (err) {
    status = FAILED;
    text = null;
    error = String((err && err.message) || err);
    store.emit(taskId, 'task.exception', { message: error, stack: String((err && err.stack) || '').slice(-2000) });
  }

  const finished = now();
  const current = store.fetchTask(taskId);
  if (current && current.status === CANCELLED) {
    status = CANCELLED;
    error = 'cancelled';
  }
  const durationMs = Math.round((finished - started) * 1000);

  // 跑完 != 跑对。调用方声明了验收谓词（expect / expect_regex）时，节点不自己
  // 判分——判定权在控制面（semantics: verifying.owner = control）。节点只把
  // 「工作做完了、原文在此」如实挂成 verifying，等 POST /resolve_verification
  // 带回结论再落终态。这样「命令跑成功了」永远不会冒充「结果是对的」。
  if (status === COMPLETED && task.require_verification) {
    store.updateTask(taskId, {
      status: VERIFYING,
      result_text: text,
      duration_ms: durationMs,
      error: null,
      error_class: null,
      retryable: null,
    });
    store.emit(taskId, 'task.verifying', { duration_ms: durationMs, awaiting: 'control' });
    finishSideEffects(taskId, task, started, text, null, workCtx.artifactRoot);
    log.info('awaiting verdict', { task_id: taskId, duration_ms: durationMs });
    return;
  }

  // 错误分类只在协议层：节点不自带「哪些错可重试」的名单。
  let cls = { error_class: null, retryable: null, matched: null };
  if (status !== COMPLETED) {
    cls = proto && proto.ok
      ? proto.mod.classifyError(error || '')
      : { error_class: 'unknown', retryable: false, matched: null };
  }

  store.updateTask(taskId, {
    status,
    finished_at: finished,
    duration_ms: durationMs,
    result_text: text,
    error,
    error_class: cls.error_class,
    retryable: cls.retryable === null || cls.retryable === undefined ? null : cls.retryable ? 1 : 0,
  });
  store.emit(taskId, 'task.' + status, {
    duration_ms: durationMs,
    error_class: cls.error_class,
    retryable: cls.retryable,
    matched: cls.matched,
  });

  finishSideEffects(taskId, task, started, text, error, workCtx.artifactRoot);
}

/**
 * 为任务准备独立 worktree，返回「在哪跑、产物从哪扫」。
 *
 * 建失败时抛 worktree_unavailable:…——这条错误被协议层归为 semantic（不可重试）：
 * 仓库不在、id 非法这类问题重试三次也还是同一个结果，只会把队列堵住。
 *
 * 刻意不清理旧 worktree：同一个 task_id 重试时要能看到上一轮写了什么，而不是
 * 从空白目录重新猜。
 */
function setupWorktree(taskId, task) {
  const wt = createWorktree({ cwd: task.cwd || WORKSPACE_DIR, taskId });
  if (!wt.ok) throw new Error('worktree_unavailable: ' + wt.error);
  store.updateTask(taskId, { worktree_path: wt.path, worktree_branch: wt.branch, worktree_repo: wt.repo });
  store.emit(taskId, 'task.worktree', {
    path: wt.path,
    branch: wt.branch,
    base_commit: wt.base_commit,
    reused: wt.reused,
    dirty_base: wt.dirty,
    dirty_count: wt.dirty_count,
  });
  log.info(wt.reused ? 'worktree reused' : 'worktree created', {
    task_id: taskId,
    branch: wt.branch,
    path: wt.path,
  });
  // 产物从 worktree 根扫而不是从 workdir 扫：任务可能写到自己 cwd 之外的目录，
  // 但不会写到 worktree 之外（那是另一个任务的地盘）。
  return { cwd: wt.workdir, artifactRoot: wt.path, worktree: wt };
}

/** 产物快照 + 落日志：终态与 verifying 都要做（工作已经做完了）。 */
function finishSideEffects(taskId, task, started, text, error, artifactRoot) {
  try {
    const arts = snapshotArtifacts(store, taskId, artifactRoot || task.cwd, started);
    if (arts.length) log.info('artifacts captured', { task_id: taskId, count: arts.length });
  } catch (err) {
    log.warn('artifact scan failed', { task_id: taskId, detail: String((err && err.message) || err) });
  }

  cancelFlags.delete(taskId);
  // 活干完了（或挂了）就归还租约，但 lease_token 留着——它记录的是
  // 「这条任务最后一次执行是谁跑的」，事后排障要用。
  store.releaseLease(taskId);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(path.join(LOG_DIR, taskId + '.log'), (text || '') + (error ? '\n--- error ---\n' + error : ''));
  } catch {
    /* 日志写失败不影响任务结论 */
  }
}

/**
 * 心跳：每 HEARTBEAT_MS 给所有在跑的任务续一次租，并给 worker 记录打一次点。
 *
 * 为什么心跳由「整个进程」发而不是「每个任务各起一个定时器」：任务在 worker
 * 池里排队，同时最多 WORKERS 个在跑；一个进程级定时器就够，也不会因为某个
 * 任务被 kill 而漏掉一条定时器。
 *
 * 空闲时不发事件：事件流是给控制面省轮询用的，没活干还每 10 秒推一条
 * 就是纯噪音（一天 8640 条空事件）。
 */
function heartbeatLoop() {
  const timer = setInterval(() => {
    try {
      const running = store.runningTasks();
      for (const t of running) store.renewLease(t.task_id, LEASE_TTL_S);
      store.beatWorker(WORKER_ID);
      if (running.length) {
        store.emit('', 'worker.heartbeat', {
          worker_id: WORKER_ID,
          node_id: NODE_ID,
          leases: running.length,
          tasks: running.map((t) => t.task_id),
          ttl_s: LEASE_TTL_S,
        });
      }
    } catch (err) {
      log.warn('heartbeat failed', { detail: String((err && err.message) || err) });
    }
  }, HEARTBEAT_MS);
  timer.unref();
  return timer;
}

async function workerLoop(idx) {
  for (;;) {
    const taskId = await take();
    try {
      await runTask(taskId);
    } catch (err) {
      log.error('worker crashed', { worker: idx, task_id: taskId, detail: String((err && err.stack) || err).slice(-2000) });
    }
  }
}

// ---------------------------------------------------------------- API 路由

async function apiHandler(ctx) {
  const q = ctx.query;

  if (ctx.method === 'GET' && ctx.path === '/health') {
    ctx.send(200, {
      ok: true,
      node_id: NODE_ID,
      node_name: NODE_NAME,
      workers: WORKERS,
      runtime: 'node',
      node_version: process.version,
      db: store.dbPath,
      uptime_s: Math.round(now() - STARTED_AT),
      protocol: proto && proto.ok ? proto.version : 'unavailable',
      worker_id: WORKER_ID,
      leases: store.runningTasks().length,
      lease: { ttl_s: LEASE_TTL_S, heartbeat_ms: HEARTBEAT_MS, suspect_after_ms: SUSPECT_AFTER_MS },
      // 控制面据此判断「这条链路是不是加密的」，不必去猜 URL 的 scheme。
      tls: describeServerTls(TLS),
    });
    return;
  }

  peerOk(ctx, ALLOW);

  if (ctx.method === 'GET' && ctx.path === '/protocol') {
    const sem = proto && proto.ok ? proto.mod.semantics() : null;
    ctx.send(200, {
      protocol_version: sem ? proto.mod.PROTOCOL_VERSION : 'unavailable',
      protocol_dir: PROTOCOL_DIR,
      loaded: Boolean(proto && proto.ok),
      node_id: NODE_ID,
      event_id_scheme: 'node_id#seq',
      error_classes: sem ? sem.error_classes.map((r) => r.class) : [],
      statuses: sem ? Object.keys(sem.status) : [],
    });
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/get_task') {
    const taskId = q.get('task_id') || '';
    const task = store.fetchTask(taskId);
    if (!task) throw new HttpError(404, { error: 'task_not_found', task_id: taskId });
    task.events = store.fetchEvents(taskId, 1000).length;
    ctx.send(200, task);
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/get_result') {
    const taskId = q.get('task_id') || '';
    const task = store.fetchTask(taskId);
    if (!task) throw new HttpError(404, { error: 'task_not_found', task_id: taskId });
    ctx.send(200, {
      task_id: taskId,
      status: task.status,
      text: task.result_text,
      error: task.error,
      error_class: task.error_class,
      retryable: task.retryable === null || task.retryable === undefined ? null : Boolean(task.retryable),
      duration_ms: task.duration_ms,
      session_id: task.session_id,
      attempt: task.attempt,
      execution_id: task.execution_id,
    });
    return;
  }

  // 控制面对 verifying 任务的判定回写。节点不判谓词，只落结论——
  // 判定失败按语义错误记账（error_class=semantic，默认不可重试），
  // 是否重试仍由控制面按 plan.retry_on_validation 决定。
  if (ctx.method === 'POST' && ctx.path === '/resolve_verification') {
    const body = await ctx.json();
    const taskId = String(body.task_id || '');
    const verdict = String(body.verdict || '');
    if (verdict !== 'completed' && verdict !== 'failed') {
      throw new HttpError(400, { error: 'bad_verdict', allowed: ['completed', 'failed'] });
    }
    const task = store.fetchTask(taskId);
    if (!task) throw new HttpError(404, { error: 'task_not_found', task_id: taskId });
    if (task.status !== VERIFYING) {
      // 已经被判过（或根本没进过验收）：返回现状态，让控制面自己去对齐，
      // 不重复覆盖 —— 判定是控制面的决定，节点不替它翻案。
      ctx.send(200, {
        task_id: taskId,
        status: task.status,
        verified: false,
        note: task.status === 'completed' || task.status === 'failed' ? 'already_resolved' : 'not_verifying',
      });
      return;
    }
    const reason = String(body.reason || '').slice(0, 2000);
    const finished = now();
    const durationMs = task.started_at ? Math.round((finished - task.started_at) * 1000) : task.duration_ms;
    store.updateTask(taskId, {
      status: verdict,
      finished_at: finished,
      duration_ms: durationMs,
      error: verdict === 'failed' ? reason || 'verification failed' : null,
      error_class: verdict === 'failed' ? 'semantic' : null,
      retryable: verdict === 'failed' ? 0 : null,
    });
    store.emit(taskId, 'task.' + verdict, { verified: true, reason, duration_ms: durationMs });
    log.info('verdict recorded', { task_id: taskId, verdict, duration_ms: durationMs });
    ctx.send(200, { task_id: taskId, status: verdict, verified: true, duration_ms: durationMs });
    return;
  }

  /**
   * 事件流（SSE）。控制面连一次就能收到这个节点之后的所有事件，
   * 不必再对每个任务每 700ms 轮询一次。
   *
   * `?since=<seq>` 是断线重连用的游标：客户端把最后收到的 seq 带回来，
   * 断线期间的事件会被补齐，不会因为重连而丢事件。
   */
  if (ctx.method === 'GET' && ctx.path === '/events') {
    // since=latest 表示「只要从现在开始的」：长连接消费者通常不需要历史，
    // 灌几千条回放既慢又容易把客户端的内存打满。
    const rawSince = q.get('since');
    const since = rawSince === 'latest' ? store.maxSeq() : Number(rawSince || 0);
    const taskFilter = q.get('task_id') || null;
    await sseStream(ctx, {
      since,
      // 回放与实时订阅都走同一个 task 过滤，避免「回放里有、实时里没有」。
      replay: (from) => store.eventsSince(from, 2000).filter((e) => !taskFilter || e.task_id === taskFilter),
      subscribe: (fn) =>
        store.subscribe((ev) => {
          if (taskFilter && ev.task_id !== taskFilter) return;
          fn(ev);
        }),
      hello: { node_id: NODE_ID, since, task_id: taskFilter, protocol: proto && proto.ok ? proto.version : 'unavailable' },
    });
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/get_logs') {
    const taskId = q.get('task_id') || '';
    const limit = Number(q.get('limit') || 200);
    ctx.send(200, { task_id: taskId, events: store.fetchEvents(taskId, limit) });
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/list_artifacts') {
    const taskId = q.get('task_id') || '';
    const rows = store.fetchArtifacts(taskId);
    ctx.send(200, {
      task_id: taskId,
      count: rows.length,
      artifacts: rows.map((r) => ({ path: r.path, size: r.size, sha256: r.sha256 })),
    });
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/get_artifact') {
    const taskId = q.get('task_id') || '';
    const want = q.get('path') || '';
    const row = store.fetchArtifacts(taskId).find((r) => r.path === want);
    if (!row) throw new HttpError(404, { error: 'artifact_not_found', task_id: taskId, path: want });
    let buf;
    try {
      buf = fs.readFileSync(row.abs_path).subarray(0, 8 * 1024 * 1024);
    } catch (err) {
      throw new HttpError(410, { error: 'artifact_unreadable', detail: String((err && err.message) || err) });
    }
    ctx.send(200, {
      task_id: taskId,
      path: row.path,
      size: buf.length,
      sha256: row.sha256,
      encoding: 'base64',
      content: buf.toString('base64'),
    });
    return;
  }

  // 隔离产物用完要能收：worktree 不自动合并，改动留在分支上，
  // 但目录本身不该永久堆在节点磁盘里。删除是显式动作（不同于合并——那个我们没有）。
  if (ctx.method === 'POST' && ctx.path === '/remove_worktree') {
    const body = await ctx.json();
    const taskId = String(body.task_id || '');
    const task = store.fetchTask(taskId);
    if (!task) throw new HttpError(404, { error: 'task_not_found', task_id: taskId });
    if (task.status === RUNNING || task.status === QUEUED) {
      throw new HttpError(409, { error: 'task_active', task_id: taskId, status: task.status });
    }
    if (!task.worktree_path) throw new HttpError(404, { error: 'no_worktree', task_id: taskId });
    const keepBranch = body.keep_branch === true;
    const r = removeWorktree({
      repo: task.worktree_repo,
      path: task.worktree_path,
      branch: keepBranch ? null : task.worktree_branch,
      keepBranch,
    });
    if (!r.ok) throw new HttpError(409, { error: 'worktree_remove_failed', detail: r.error });
    // 台账留痕：分支还在的时候把路径清掉，否则会指着一个已删除的目录。
    store.updateTask(taskId, { worktree_path: null });
    store.emit(taskId, 'task.worktree_removed', { path: task.worktree_path, branch_kept: keepBranch });
    ctx.send(200, { task_id: taskId, removed: true, path: task.worktree_path, branch: task.worktree_branch, branch_deleted: r.branchDeleted, branch_kept: keepBranch });
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/list_tasks') {
    const limit = Number(q.get('limit') || 50);
    ctx.send(200, { tasks: store.listTasks(limit) });
    return;
  }

  // Worker 注册：只回一个 uuid 就扔掉的话，问「这台机器上有几个 worker、
  // 最后心跳什么时候」只能靠 ps。落库之后 /list_workers 直接答。
  if (ctx.method === 'POST' && ctx.path === '/register_worker') {
    const body = await ctx.json();
    const workerId = String(body.worker_id || crypto.randomUUID().replace(/-/g, ''));
    const capabilities = ['submit_task', 'cancel_task', 'restart_recovery', 'events', 'lease'];
    store.registerWorker({ workerId, runtime: body.runtime || 'dsh_next', capabilities, pid: process.pid });
    store.emit('', 'worker.registered', { worker_id: workerId, node_id: NODE_ID, runtime: body.runtime || 'dsh_next' });
    ctx.send(200, {
      worker_id: workerId,
      node_id: NODE_ID,
      runtime: body.runtime || 'dsh_next',
      capabilities,
      registered_at: now(),
      lease: { ttl_s: LEASE_TTL_S, heartbeat_ms: HEARTBEAT_MS },
    });
    return;
  }

  if (ctx.method === 'GET' && ctx.path === '/list_workers') {
    // 只查一次：查两次既浪费，也可能让 count 与 workers 对不上（中间有新注册）。
    const workers = store.listWorkers({ staleAfterMs: SUSPECT_AFTER_MS });
    ctx.send(200, {
      node_id: NODE_ID,
      this_worker: WORKER_ID,
      count: workers.length,
      alive: workers.filter((w) => w.alive).length,
      workers,
    });
    return;
  }

  if (ctx.method === 'POST' && ctx.path === '/submit_task') {
    const body = await ctx.json();
    const prompt = String(body.prompt || '').trim();
    if (!prompt) throw new HttpError(400, { error: 'prompt_required' });
    const taskId = String(body.task_id || 'task-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12));
    const runtime = body.runtime || 'dsh_next';
    let doc = { task_id: taskId, prompt, runtime, timeout_s: Number(body.timeout_s) || DEFAULT_TIMEOUT };
    if (body.cwd) doc.cwd = body.cwd;
    if (body.require_artifacts) doc.require_artifacts = true;
    // 原样透传，不做 Boolean() 强转：传 "yes" 是调用方的 bug，应该被 schema 拒掉，
    // 而不是被悄悄解释成 true 后跑在一个用户没预期的隔离目录里。
    if (body.isolate !== undefined) doc.isolate = body.isolate;
    // 验收谓词随任务下发（task schema 原生字段，不额外发明字段）。节点不解谓词，
    // 但必须知道「这个任务有验收」——否则会把「跑完了」直接写成 completed。
    if (body.expect !== undefined) doc.expect = String(body.expect);
    if (body.expect_regex !== undefined) doc.expect_regex = String(body.expect_regex);
    if (body.expect_flags !== undefined) doc.expect_flags = String(body.expect_flags);
    // 用哪个助手跑，由控制面按声明表判定后下发。agent 是协议字段（只描述
    // 「要谁做」）；agent_profile / agent_patch 是传输层的起进程参数，描述「这台
    // 机器怎么起进程」，不属于 Task，所以不进 doc 过 schema。
    if (body.agent !== undefined) doc.agent = String(body.agent).slice(0, 64);
    const agentProfile = body.agent_profile ? String(body.agent_profile).slice(0, 64) : null;
    // patch 是相对仓库根的路径（声明表里怎么写就怎么传）。在这里解析成这台机器上的
    // 绝对路径再存：只有节点知道自己的仓库装在哪，控制面猜不到。
    const agentPatch = body.agent_patch ? resolvePatch(String(body.agent_patch).slice(0, 1024), REPO) : null;
    if (doc.runtime === 'dsh_next') {
      // 两件配置错都在入队前拒掉：入队之后才失败，控制面会按「可重试」重试三次，
      // 而配置错重试一百次也一样，只会把一句 clear 的错误刷成十行日志。
      if (agentProfile && !profileExists(agentProfile)) {
        throw new HttpError(422, {
          error: 'agent_profile_missing',
          task_id: taskId,
          profile: agentProfile,
          looked_in: profilesRoot(),
        });
      }
      if (agentPatch && !fs.existsSync(agentPatch)) {
        throw new HttpError(422, { error: 'agent_patch_missing', task_id: taskId, patch: agentPatch });
      }
    }

    if (proto && proto.ok) {
      const res = proto.mod.parse('task', doc, false);
      if (!res.ok) throw new HttpError(422, { error: 'protocol_violation', protocol: proto.version, detail: res.errors });
      for (const warn of res.warnings || []) log.warn('protocol warning', { task_id: taskId, detail: warn });
      doc = res.value;
    }

    const requireVerification = doc.expect !== undefined || doc.expect_regex !== undefined;
    // 幂等键由控制面按「计划:任务#第几次尝试」给出。它不是协议字段（Task 只
    // 描述要什么），是传输层的去重凭据，所以不塞进 doc 里过 schema 校验。
    const idemKey = body.idempotency_key ? String(body.idempotency_key).slice(0, 160) : null;
    const existing = store.fetchTask(taskId);
    if (existing && !TERMINAL.includes(existing.status)) {
      // 还在跑/排队：都不重复执行。但要让调用方看得出「这是不是它自己那条」：
      // 同一个幂等键 = 它自己的重放（安静去重）；不同的键 = 有别的执行者
      // 盯着同一个 task_id（必须显式报出来，否则两次派发会悄悄合并成一次）。
      // 注意：这里绝不取消正在跑的那一份——别人的活不能由新请求来打断。
      const sameExecution = Boolean(idemKey && existing.idempotency_key && existing.idempotency_key === idemKey);
      ctx.send(200, {
        task_id: taskId,
        status: existing.status,
        deduplicated: true,
        attempt: existing.attempt,
        lease_token: existing.lease_token || null,
        execution_match: sameExecution ? 'same' : idemKey ? 'different' : 'unknown',
        note: sameExecution ? 'idempotent_replay' : 'already_in_flight',
      });
      return;
    }
    if (existing && TERMINAL.includes(existing.status) && !body.rerun) {
      // 已经结束的 task_id 再次提交：默认不再执行（重跑必须显式 rerun:true）。
      // 掉到 INSERT 会撞主键报 500 —— 重放请求不该把节点打成 500。
      ctx.send(200, {
        task_id: taskId,
        status: existing.status,
        attempt: existing.attempt,
        deduplicated: true,
        note: 'already_terminal',
        rerun_required: true,
      });
      return;
    }

    if (existing && body.rerun) {
      // 同一 task_id 的第 N 次尝试：台账行不新增，换 execution_id 后重新入队。
      // attempt 以控制面下发的为准（L1 决定重试次数），缺失时才自增。
      const attempt = Number(body.attempt) || Number(existing.attempt || 1) + 1;
      store.updateTask(taskId, {
        status: QUEUED,
        attempt,
        execution_id: null,
        runtime: doc.runtime,
        prompt: doc.prompt,
        // 不能继承上一次执行的 cwd。task_id 在不同计划之间会重名（两个计划都有
        // "verify" 很常见），继承会让新任务跑进上一个计划留下的目录里 —— 表现是
        // 「文件明明在，test -f 却 exit=1」，而且怎么重试都一样。
        cwd: doc.cwd || WORKSPACE_DIR,
        timeout_s: doc.timeout_s,
        started_at: null,
        finished_at: null,
        duration_ms: null,
        result_text: null,
        error: null,
        error_class: null,
        retryable: null,
        require_verification: requireVerification ? 1 : 0,
        isolate: doc.isolate ? 1 : 0,
        idempotency_key: idemKey,
        agent: doc.agent || null,
        agent_profile: agentProfile,
        agent_patch: agentPatch,
        lease_token: null,
        lease_until: null,
        heartbeat_at: null,
      });
      store.emit(taskId, 'task.retried', { attempt, requested_attempt: body.attempt, require_verification: requireVerification, agent: doc.agent || null, agent_profile: agentProfile });
      enqueue(taskId);
      ctx.send(200, { task_id: taskId, status: QUEUED, attempt, rerun: true, accepted_at: now() });
      return;
    }

    const cwd = doc.cwd || WORKSPACE_DIR;
    try {
      fs.mkdirSync(cwd, { recursive: true });
    } catch {
      /* 建目录失败让任务自己暴露 */
    }
    const firstAttempt = Number(body.attempt) || 1;
    store.insertTask({
      task_id: taskId, runtime: doc.runtime, prompt: doc.prompt, cwd, timeout_s: doc.timeout_s,
      attempt: firstAttempt, require_verification: requireVerification ? 1 : 0,
      isolate: doc.isolate === true,
      idempotency_key: idemKey,
      agent: doc.agent || null,
      agent_profile: agentProfile,
      agent_patch: agentPatch,
    });
    store.emit(taskId, 'task.accepted', {
      runtime: doc.runtime, attempt: firstAttempt, requested_attempt: body.attempt, require_verification: requireVerification,
      agent: doc.agent || null, agent_profile: agentProfile,
    });
    enqueue(taskId);
    ctx.send(200, { task_id: taskId, status: QUEUED, accepted_at: now(), runtime: doc.runtime, attempt: firstAttempt });
    return;
  }

  if (ctx.method === 'POST' && ctx.path === '/cancel_task') {
    const body = await ctx.json();
    const taskId = body.task_id || '';
    const task = store.fetchTask(taskId);
    if (!task) throw new HttpError(404, { error: 'task_not_found', task_id: taskId });
    if (TERMINAL.includes(task.status)) {
      ctx.send(200, { task_id: taskId, status: task.status, note: 'already_terminal' });
      return;
    }
    cancelFlags.add(taskId);
    store.updateTask(taskId, { status: CANCELLED, finished_at: now(), error: 'cancelled' });
    store.emit(taskId, 'task.cancelled', {});
    ctx.send(200, { task_id: taskId, status: CANCELLED });
    return;
  }

  throw new HttpError(404, { error: 'no_route', path: ctx.path });
}

// ---------------------------------------------------------------- 执行口

async function execHandler(ctx, allow) {
  if (ctx.method === 'GET' && (ctx.path === '/ping' || ctx.path === '/health')) {
    ctx.send(200, {
      ok: true,
      node_id: NODE_ID,
      pid: process.pid,
      user: os.userInfo().username,
      uptime_s: Math.round(now() - STARTED_AT),
    });
    return;
  }
  // 执行通道同时接受桥令牌（v1 客户端）与网关令牌（控制面 CLI）
  peerOk(ctx, allow, [BRIDGE_TOKEN, TOKEN]);
  // 大文件推送：一次 HTTP 传完，不再把 base64 切成几千个 /exec 小片段。
  // 部署时要把整包代码送到节点，切片段传 300+ 次既慢又容易半途失败。
  if (ctx.method === 'POST' && ctx.path === '/upload') {
    const target = String(ctx.query.get('path') || '').trim();
    if (!target) throw new HttpError(400, { error: 'path_required' });
    const abs = path.resolve(target);
    if (!uploadAllowed(abs, UPLOAD_ROOTS)) throw new HttpError(403, { error: 'path_not_allowed', path: abs });
    let dest;
    try {
      dest = await receiveFile(ctx.req, abs, UPLOAD_MAX);
    } catch (err) {
      // 超限时请求体还没读完：回完 413 再关连接，否则客户端只看到 socket 断。
      if (err instanceof HttpError && err.status === 413) {
        ctx.res.on('finish', () => ctx.req.destroy());
        ctx.res.setHeader('Connection', 'close');
      }
      throw err;
    }
    log.info('upload', { path: abs, bytes: dest.bytes });
    ctx.send(200, { ok: true, path: abs, bytes: dest.bytes, sha256: dest.sha256 });
    return;
  }
  if (ctx.method === 'POST' && ctx.path === '/exec') {
    const body = await ctx.json();
    const cmd = String(body.cmd || body.command || '').trim();
    if (!cmd) throw new HttpError(400, { error: 'cmd_required' });
    const timeoutS = Number(body.timeout) || Number(body.timeout_s) || 120;
    const started = Date.now();
    const r = await runRaw(cmd, timeoutS);
    log.info('exec', { ms: Date.now() - started, exit: r.exit, chars: (r.stdout || '').length });
    ctx.send(200, { exit: r.exit, stdout: r.stdout, stderr: r.stderr, timed_out: r.timed_out, ms: Date.now() - started });
    return;
  }
  throw new HttpError(404, { error: 'no_route', path: ctx.path });
}

// ---------------------------------------------------------------- 启动

async function main() {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  proto = await loadProtocol(PROTOCOL_DIR);
  if (!proto.ok) log.warn('protocol layer unavailable', { dir: PROTOCOL_DIR, detail: proto.error });

  const leaseCfg = applyLeaseConfig();
  log.info('lease', leaseCfg);

  const rec = store.recoverOnBoot();
  log.info('recovered', { running: rec.recovered, requeued: rec.requeued.length });

  // 顺手清掉一周没心跳的历史行：注册表是「现在有谁」，不是审计日志。
  const pruned = store.pruneWorkers();
  if (pruned) log.info('pruned stale workers', { count: pruned });
  store.registerWorker({
    workerId: WORKER_ID,
    runtime: 'node',
    capabilities: ['submit_task', 'cancel_task', 'restart_recovery', 'events', 'lease'],
    pid: process.pid,
  });
  store.emit('', 'worker.registered', { worker_id: WORKER_ID, node_id: NODE_ID, runtime: 'node' });
  heartbeatLoop();

  for (let i = 0; i < WORKERS; i += 1) workerLoop(i);
  for (const taskId of rec.requeued) enqueue(taskId);

  const api = await serve({ host: BIND, port: PORT, name: 'agent-api', log, tls: TLS }, (ctx) => apiHandler(ctx));
  log.info('listening', { port: api.port, role: 'api', bind: BIND, node_id: NODE_ID, tls: api.protocol });
  /**
   * 明文 + 广播地址 = 同网段任何人拿到令牌就能提交任意 shell。
   * 这不是默认行为的错（局域网里 TLS 要自己签证书），但必须在启动时说出来，
   * 而不是等出事以后从文档里翻。
   */
  if (!TLS.enabled && BIND !== '127.0.0.1' && BIND !== '::1') {
    log.warn('plaintext transport', { hint: 'run deploy/certs.mjs, then set DSH_TLS_CERT/DSH_TLS_KEY/DSH_TLS_REQUIRE=1' });
  }
  if (!ALLOW.has('127.0.0.1')) log.warn('allowlist without loopback', { allow: Array.from(ALLOW) });
  // 放行了非回环地址却没设 token：同网段任何一台机器都能调执行口跑 shell。
  // 不硬性拒绝（老部署可能就是无 token 的局域网直连），但必须在启动时吼出来。
  const exposed = [...new Set([...ALLOW, ...WIRE_ALLOW])].filter((ip) => ip !== '127.0.0.1' && ip !== '::1' && ip !== 'localhost');
  if (exposed.length && !TOKEN) {
    log.warn('non-loopback peer allowed without DSH_GATEWAY_TOKEN: execution is unauthenticated', { allow: exposed });
  }
  log.info('allowlist', { allow: Array.from(ALLOW).join(','), hint: 'DSH_GATEWAY_ALLOW 或 nodes.json 的 allow 字段' });
  const servers = [api];

  if (WIRE_PORT > 0) {
    const wire = await serve({ host: '0.0.0.0', port: WIRE_PORT, name: 'agent-exec', log, tls: TLS }, (ctx) => execHandler(ctx, WIRE_ALLOW));
    servers.push(wire);
    log.info('listening', { port: wire.port, role: 'exec', bind: '0.0.0.0' });
  }
  if (CMD_PORT > 0) {
    /**
     * 这个口故意不套 TLS：它只绑 127.0.0.1，跨机流量由 tailscale serve 终结 TLS
     * 再以明文转发进来。本机环回不是网线，给它加证书只会让 tailscale 配置更脆
     * （serve 的后端就得改成 https+insecure）。别「顺手补齐」——文档里的口径跟着这里走。
     */
    const local = new Set(['127.0.0.1', '::1']);
    const cmd = await serve({ host: '127.0.0.1', port: CMD_PORT, name: 'agent-exec-local', log }, (ctx) => execHandler(ctx, local));
    servers.push(cmd);
    log.info('listening', { port: cmd.port, role: 'exec-local', bind: '127.0.0.1' });
  }

  const shutdown = async () => {
    log.info('shutting down');
    for (const s of servers) await s.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log.error('fatal', { detail: String((err && err.stack) || err) });
  process.exit(1);
});
