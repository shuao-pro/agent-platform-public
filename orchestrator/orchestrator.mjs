#!/usr/bin/env node
/**
 * Windows 侧编排器（控制面）。
 *
 * 职责边界是刻意划死的：这里不做规划，LLM 才做规划。它只回答四个问题——
 *   Task Manager : 计划载入 + 台账持久化（Ledger）
 *   Scheduler    : 依赖是否满足（纯图逻辑，core/plan.mjs）
 *   Dispatcher   : 就绪任务交给哪台机器（本机适配器或远端节点）
 *   Validator    : 结果是否满足计划里声明的谓词
 *   Retry        : 退避公式来自协议层，控制面不自己算
 *
 * 用法：
 *   node orchestrator/orchestrator.mjs run    <plan.json> [--state <dir>]
 *   node orchestrator/orchestrator.mjs status <plan.json>
 *   node orchestrator/orchestrator.mjs resume <plan.json>
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from '../core/args.mjs';
import { STATE_DIR, BUILD_DIR, REPO } from '../core/paths.mjs';
import { loadPlan, describePlanErrors, routeTask, isLocalRuntime, readyTasks, blockedReason, allTerminal, tally } from '../core/plan.mjs';
import { Ledger } from '../core/ledger.mjs';
import { clientFromEnv } from '../core/gateway-client.mjs';
import { int, str } from '../core/config.mjs';
import { parse as parseProto, classifyError, backoffMs as protoBackoff, semantics, PROTOCOL_VERSION } from '../protocol/semantic.mjs';
import { runLocalAcp } from '../nodes/win/local-dsh.mjs';
import { createWorktree } from '../core/worktree.mjs';
import { loadRegistry, selectAgent, usesAgent } from '../core/agents.mjs';
import { loadCliAgents, runCliAgent, isCliRuntime, cliAgentName } from '../core/cli-agents.mjs';
import { connectEvents } from './events.mjs';
import { assessContact, describeSuspect, decideSuspect, describePolicy, SUSPECT_AFTER_MS, SUSPECT_POLICY } from './lease.mjs';

const RETRY = semantics().retry;
const MAX_ATTEMPTS = RETRY.max_attempts;
// 事件流可用时不必轮询：SAFETY_POLL 是「万一事件没到」的兜底，不是主路径。
const POLL_MS = int('ORCHESTRATOR_POLL_MS', 700);
const SAFETY_POLL_MS = int('ORCHESTRATOR_SAFETY_POLL_MS', 10000);
// 失联升级的节奏：到预算后请节点取消，取消也要不回来时才 orphaned。
// 重试用慢节奏（30s）—— 节点那边真挂着的时候，密集打网关只会让日志更乱。
const RECLAIM_RETRY_MS = int('ORCHESTRATOR_RECLAIM_RETRY_MS', 30000);
const MAX_RECLAIM = int('ORCHESTRATOR_MAX_RECLAIM', 3);
const BRIDGE_SCRIPT = path.join(REPO, 'nodes', 'win', 'llm-bridge.mjs');
const gw = clientFromEnv();

const args = parseArgs(process.argv.slice(2));
const cmd = args.positional[0] || 'run';
const planPath = args.positional[1];
const stateDir = args.get('state', STATE_DIR);

function log(line) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log('[' + ts + '] ' + line);
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}

if (!planPath) fail('usage: node orchestrator/orchestrator.mjs run|status|resume <plan.json>');

// 装载只有一个实现（core/plan.mjs 的 loadPlan）：读 → 协议 strict → 图校验 → id。
// 这四步的先后是契约 —— schema 是 additionalProperties:false，内部 id 必须在它之后补；
// 环与悬空依赖只有图这一层看得见，编排器绝不能跳过。
const loaded = loadPlan(planPath, { parse: parseProto });
if (!loaded.ok) {
  const where = loaded.stage === 'graph' ? 'plan rejected: ' : 'plan rejected by protocol ' + PROTOCOL_VERSION + ': ';
  fail(where + describePlanErrors(loaded.errors));
}
for (const w of loaded.warnings) console.error('plan warning: ' + w);
const plan = loaded.plan;
const planId = loaded.id;
const tasks = loaded.tasks;
const maxConcurrency = plan.max_concurrency || 4;
// 谓词未满足属于 semantic（协议里不可重试），除非计划显式声明可重入。
const retryOnValidation = plan.retry_on_validation === true;
// 失联后是否允许「宁可重跑也不卡住」。默认 false：重跑会把副作用再放一遍，
// 这个取舍必须由写计划的人显式做出来，不能由控制面替他决定。
const retryOnSuspectPlan = plan.retry_on_suspect === true;

// CLI agent（cli:<name>）在两端都能跑：本机和节点上装没装是这个声明表的事。
// 这里读一次，之后「本机还是远端」的判断都用同一份。
let cliRegistry = { agents: {} };
try {
  cliRegistry = loadCliAgents();
} catch (err) {
  fail('cli agents: ' + String((err && err.message) || err));
}

// route:"auto" 在派发前一次性解析，之后 status/debug 看到的都是同一个答案。
for (const t of tasks) {
  const d = routeTask(t);
  t._runtime = d.runtime;
  t._route_reason = d.reason;
}

// 用哪个助手是同一类判断：也在这里一次性钉死，之后 status / 台账 / 节点看到的是
// 同一个答案。计划显式写了就算显式；没写就按声明表的规则匹配；最后落默认。
// 声明表本身不合法（规则指向不存在的 agent、正则写坏、任务要写却给了只读 agent）
// 一律在开跑前拒绝 —— 跑到一半才发现「这个 agent 干不了」只是白白烧掉一次重试。
try {
  const registry = loadRegistry();
  for (const t of tasks) {
    // shell 任务不起 dsh 会话，没有「助手」可言；给它记一个 coder 只会让台账说谎
    // （看起来像跑过 ACP，实际是 cmd.exe）。
    if (isCliRuntime(runtimeOf(t))) {
      // CLI agent 的「助手」就是那个 runtime 自己（cli:codex 就是 codex），
      // 再套一层 dsh profile 等于要它用另一个模型去想，纯属自欺。
      t._agent = null;
      t._agent_reason = 'cli runtime (' + runtimeOf(t) + ')';
      continue;
    }
    if (!usesAgent(runtimeOf(t))) {
      t._agent = null;
      t._agent_reason = 'shell runtime (no agent)';
      continue;
    }
    const r = selectAgent(t, registry);
    t._agent = r.name;
    t._agent_profile = r.profile;
    t._agent_patch = r.patch; // 相对仓库根：跨机器只能传这个
    t._agent_patch_abs = r.patch_abs;
    t._agent_reason = r.reason;
    // status/debug 只是读台账，不必把「选了谁」再喊一遍；run 时喊出来才是有用的证据。
    if (cmd === 'run' || cmd === 'resume') log('agent ' + t.id + ' -> ' + t._agent + ' (' + r.reason + ')');
  }
} catch (err) {
  fail('agents: ' + String((err && err.message) || err));
}

const ledger = new Ledger({ planId, dir: stateDir, tasks });
let state = ledger.load();
const save = () => ledger.save();
const inflight = new Map();

// ---- 事件驱动：SSE 到达时立刻唤醒主循环，替代固定 700ms 轮询 ----
const dirty = new Set(); // 有事件的本地任务 id
let wake = null; // 主循环正在等的时候，用它叫醒
let eventBus = null;
let lastSafetyPoll = 0;

function wakeLoop() {
  if (!wake) return;
  const fn = wake;
  wake = null;
  fn();
}

/** 等一个「有事发生」或超时。事件到了就立刻返回，不等满。 */
function waitActivity(ms) {
  if (dirty.size) return Promise.resolve('event');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wake = null;
      resolve('timeout');
    }, ms);
    wake = () => {
      clearTimeout(timer);
      resolve('event');
    };
  });
}

/** 网关 task_id → 本地 task id。事件只带网关 id，主循环只认本地 id。 */
function localIdOf(gatewayTaskId) {
  for (const [localId, info] of inflight) {
    if (info.gatewayTaskId === gatewayTaskId) return localId;
  }
  return null;
}

function runtimeOf(task) {
  return task._runtime || task.runtime;
}

/** 这个任务是否声明了验收谓词：有谓词才值得在 verifying 上停一次。 */
function needsVerification(task) {
  return task.expect !== undefined || task.expect_regex !== undefined;
}

/** Validator：对结果文本做计划声明的谓词判断。 */
function validate(task, text) {
  if (task.expect_regex) {
    const re = new RegExp(task.expect_regex, task.expect_flags || '');
    const ok = re.test(text || '');
    return { ok, note: (ok ? 'matched ' : 'did not match ') + '/' + task.expect_regex + '/' };
  }
  if (task.expect !== undefined) {
    const ok = String(text || '').includes(String(task.expect));
    return { ok, note: (ok ? 'contains ' : 'missing ') + JSON.stringify(task.expect) };
  }
  return { ok: true, note: 'no expectation declared' };
}

/** 完成/失败/重试的唯一出口，本地与远端共用，避免两套判定漂移。 */
function applyOutcome(task, s, outcome, verdict) {
  if (verdict.ok) {
    s.status = 'completed';
    s.result = (outcome.text || '').slice(0, 4000);
    s.error = null;
    s.error_class = null;
    s.retryable = null;
    s.finished_at = Date.now();
    s.validation = verdict.note;
    log('completed ' + task.id + ' in ' + (s.finished_at - s.started_at) + 'ms — ' + verdict.note);
    save();
    return;
  }

  // 分类顺序：执行本身的失败优先于谓词判定。一条命令 exit=7 又没打出期望
  // 字符串时，原因是 tool，不是语义。
  const runtimeCls = outcome.error ? classifyError(outcome.error) : null;
  const verdictCls = classifyError(verdict.note);
  const cls = runtimeCls && runtimeCls.error_class !== 'unknown' ? runtimeCls : verdictCls;
  const retryable = cls.retryable || (cls.error_class === 'semantic' && retryOnValidation);
  const maxAttempts = task.max_attempts || MAX_ATTEMPTS;

  s.error = (outcome.error || 'validation failed') + ' | ' + verdict.note;
  s.result = (outcome.text || '').slice(0, 1500);
  // verifying 期间写的是 'pending: <note>'（给 observe 显示用），判完必须换成结论，
  // 否则失败任务会一直挂着「pending」字样。
  s.validation = verdict.note;
  s.error_class = cls.error_class;
  s.retryable = retryable;

  if (retryable && s.attempts < maxAttempts) {
    s.status = 'pending';
    s.next_attempt_at = Date.now() + protoBackoff(s.attempts);
    log('failed ' + task.id + ' [' + cls.error_class + '] (' + verdict.note + '), retry ' +
      s.attempts + '/' + maxAttempts + ' in ' + protoBackoff(s.attempts) + 'ms');
  } else {
    s.status = 'failed';
    s.finished_at = Date.now();
    log('failed ' + task.id + ' permanently [' + cls.error_class +
      (retryable ? ', attempts exhausted' : ', non-retryable') + ']: ' + s.error.slice(0, 160));
  }
  save();
}

async function dispatchLocal(task) {
  const rt = runtimeOf(task);
  const s = ledger.get(task.id);
  s.attempts += 1;
  s.status = 'running';
  s.executor = 'windows';
  s.started_at = Date.now();
  save();
  log('route ' + task.id + ' -> windows (' + (task._route_reason || 'explicit') + ')');
  log('dispatch ' + task.id + ' -> LOCAL (' + rt + ', attempt ' + s.attempts + ')');

  try {
    // 本机运行时同样要隔离：两个任务共用一个工作区时，谁的 write 最后落盘谁赢，
    // 而且失败还看不出原因。远端节点由节点自己建，这里只管本机这一份。
    let workCwd = task.cwd;
    if (task.isolate) {
      const wt = createWorktree({ cwd: task.cwd || BUILD_DIR, taskId: task.id });
      if (!wt.ok) {
        // 建不出隔离环境时宁可不跑：静默回落到共享工作区，等于把「已隔离」
        // 这个承诺偷偷换成了「没隔离」。
        const why = 'worktree_unavailable: ' + wt.error;
        log('worktree-failed ' + task.id + ': ' + wt.error);
        applyOutcome(task, s, { status: 'failed', text: '', error: why }, { ok: false, note: why });
        return;
      }
      s.worktree = { path: wt.path, branch: wt.branch, repo: wt.repo, base_commit: wt.base_commit, reused: wt.reused };
      log((wt.reused ? 'worktree-reused ' : 'worktree-created ') + task.id + ' -> ' + wt.branch + ' (' + wt.path + ')' +
        (wt.dirty ? ' base-dirty=' + wt.dirty_count : ''));
      workCwd = wt.workdir;
    }

    let outcome;
    if (isCliRuntime(rt)) {
      // CLI agent 的输出形状与 ACP / shell 一致：上层不需要知道是谁跑的。
      outcome = await runCliAgent({
        name: cliAgentName(rt),
        prompt: task.prompt,
        cwd: localCwd(task, workCwd),
        model: task.model,
        timeoutS: task.timeout_s,
        registry: cliRegistry,
        onEvent: (type, extra) => log(type + ' ' + task.id + (extra && extra.code !== undefined ? ' code=' + extra.code : '')),
      });
      if (outcome.meta && outcome.meta.bin) log('cli ' + task.id + ' -> ' + outcome.meta.agent + ' (' + outcome.meta.bin + ')');
    } else if (rt === 'local_shell') {
      outcome = await runLocalShell({ ...task, cwd: workCwd });
    } else {
      outcome = await runLocalAcp({
        prompt: task.prompt,
        cwd: workCwd || path.join(BUILD_DIR),
        timeoutMs: (task.timeout_s || 900) * 1000,
        // 用哪个 profile 起进程由 core/agents.mjs 决定，这里只负责透传：
        // 控制面自己拼一套 profile 参数，迟早会和节点那边分叉。
        agentProfile: task._agent_profile,
        agentPatch: task._agent_patch_abs,
      });
    }
    // 本机运行时也一样要经过 verifying：状态机里「跑完」和「验收通过」是两态，
    // 本地不要让它们合成一步，否则 observe/debug 看到的历史和远端不一样。
    if (outcome.status === 'completed' && needsVerification(task)) {
      s.status = 'verifying';
      save();
      const verdict = validate(task, outcome.text);
      log('verifying ' + task.id + ' — ' + verdict.note);
      applyOutcome(task, s, outcome, verdict);
      return;
    }
    const verdict = outcome.status === 'completed' ? validate(task, outcome.text) : { ok: false, note: 'runtime ' + outcome.status };
    applyOutcome(task, s, outcome, verdict);
  } catch (err) {
    s.error = String((err && err.message) || err);
    s.status = 'pending';
    s.next_attempt_at = Date.now() + protoBackoff(s.attempts);
    save();
    log('local-dispatch-failed ' + task.id + ': ' + s.error.slice(0, 160));
  }
}

/**
 * 本机运行时的默认工作目录。
 *
 * runtime/build 是产物目录、被 gitignore 掉：干净检出（CI、新机器）里并不存在，
 * 而 spawn/execSync 的 cwd 不存在时报的是「找不到可执行文件 ENOENT」——
 * 缺的是目录，不是程序。只有「我们自己挑的默认目录」才替他建；用户显式写的 cwd
 * 必须如实报错，不能替他猜。
 */
function localCwd(task, workCwd) {
  const dir = workCwd || BUILD_DIR;
  if (!task.cwd) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 建不出来就让 spawn 报它自己的错 */
    }
  }
  return dir;
}

/** local_shell 是 cmd.exe 语法，不走 bash。 */
async function runLocalShell(task) {
  const { execSync } = await import('node:child_process');
  const started = Date.now();
  // 默认工作目录是 runtime/build，而 runtime/ 是被 gitignore 的产物目录：
  // 干净检出（CI、新机器）里它并不存在，execSync 会报一个极其误导人的
  // 「spawnSync cmd.exe ENOENT」—— 缺的是 cwd，不是 cmd.exe。所以先建好。
  // 只建默认目录；用户显式给的 cwd 不存在时要如实报错，不能替他猜。
  const cwd = task.cwd || BUILD_DIR;
  if (!task.cwd) {
    try {
      fs.mkdirSync(cwd, { recursive: true });
    } catch (err) {
      return {
        status: 'failed',
        text: '',
        error: 'cannot create build dir ' + cwd + ': ' + String((err && err.message) || err),
        duration_ms: Date.now() - started,
      };
    }
  }
  try {
    const out = execSync(task.prompt, {
      cwd,
      encoding: 'utf8',
      timeout: (task.timeout_s || 600) * 1000,
      windowsHide: true,
    });
    return { status: 'completed', text: out, error: null, duration_ms: Date.now() - started };
  } catch (err) {
    return {
      status: 'failed',
      text: String(err.stdout || ''),
      error: 'exit=' + (err.status === null || err.status === undefined ? '?' : err.status) + ' ' +
        String(err.stderr || err.message || '').slice(0, 800),
      duration_ms: Date.now() - started,
    };
  }
}

async function dispatchRemote(task) {
  const s = ledger.get(task.id);
  s.attempts += 1;
  s.status = 'submitted';
  s.executor = 'mac';
  s.started_at = Date.now();
  save();
  try {
    // 提交的就是协议 Task：task_id 稳定（重试不产生新任务），attempt 让节点区分第几次。
    const body = {
      task_id: task.task_id || task.id,
      prompt: task.prompt,
      runtime: runtimeOf(task) || 'dsh_next',
      timeout_s: task.timeout_s || 600,
      attempt: s.attempts,
      // 一次 submit 就是一次明确的执行请求：节点台账里可能留着上一次运行的
      // 终态行（task_id 稳定是特性），不显式 rerun 会被当成重放而直接返回旧结果。
      // 真正的幂等由节点处理——只有「非终态」才去重，避免并发重复执行。
      rerun: true,
      // 幂等键把「同一计划的同一任务的第几次尝试」钉死。节点据此区分
      // 「我自己重放了」和「有别人也在派同一个 task_id」——后者必须报出来。
      idempotency_key: planId + ':' + task.id + '#' + s.attempts,
    };
    if (task.cwd) body.cwd = task.cwd;
    if (task.require_artifacts) body.require_artifacts = true;
    // 隔离是任务属性，跟着任务一起下发：节点建 worktree，控制面只管记账。
    if (task.isolate) body.isolate = true;
    // 用哪个助手跑：agent 是逻辑名（进 Task 过 schema），profile / patch 是起进程
    // 参数（传输层字段）。节点在入队前会再校验一次 profile 存在，缺失直接 422。
    if (task._agent) {
      body.agent = task._agent;
      body.agent_profile = task._agent_profile;
      if (task._agent_patch) body.agent_patch = task._agent_patch;
    }
    // 验收谓词跟着任务下发：节点据此把完成的活挂成 verifying 而不是 completed。
    // 判定仍在控制面（节点只回传原文），这里下发的只是「这个任务要不要验收」。
    if (task.expect !== undefined) body.expect = String(task.expect);
    if (task.expect_regex !== undefined) body.expect_regex = String(task.expect_regex);
    if (task.expect_flags !== undefined) body.expect_flags = String(task.expect_flags);
    const r = await gw.submitTask(body);
    s.gateway_task_id = r.task_id;
    s.status = 'running';
    s.lease_token = r.lease_token || null;
    if (r.execution_match === 'different') {
      // 节点上说这个 task_id 已经有一条活着的执行，而且不是我们这次派发的。
      // 不打断它（别人的活不能由新请求来取消），但必须留痕。
      log('execution-conflict ' + task.id + ': node already running ' + r.task_id + ' (attempt ' + r.attempt + ')');
    }
    inflight.set(task.id, {
      gatewayTaskId: r.task_id,
      submittedAt: Date.now(),
      lastSeen: Date.now(),
      lastStatus: 'running',
      suspectSince: null,
      suspectReason: null,
    });
    save();
    log('route ' + task.id + ' -> mac (' + (task._route_reason || 'explicit') + ')');
    if (task._agent) log('agent ' + task.id + ' -> ' + task._agent + ' (' + task._agent_profile + ')');
    log('dispatch ' + task.id + ' -> ' + r.task_id + ' (' + runtimeOf(task) + ', attempt ' + s.attempts + ')');
  } catch (err) {
    s.error = String((err && err.message) || err);
    s.status = 'pending';
    s.next_attempt_at = Date.now() + protoBackoff(s.attempts);
    save();
    log('dispatch-failed ' + task.id + ': ' + s.error.slice(0, 160) + ' (retry in ' + protoBackoff(s.attempts) + 'ms)');
  }
}

/**
 * CLI agent 的落点：默认在本机跑（二进制在控制面上），但计划显式说 affinity=mac
 * 就下发给节点——节点侧装的是同一份适配层与同一张声明表（部署脚本会带过去），
 * 「谁执行」与「用哪个适配器」是两件正交的事。
 */
function isLocalTask(task) {
  const rt = runtimeOf(task);
  if (isLocalRuntime(rt)) return true;
  return isCliRuntime(rt) && task.affinity !== 'mac';
}

async function dispatch(task) {
  return isLocalTask(task) ? dispatchLocal(task) : dispatchRemote(task);
}

/**
 * 标成 suspect：控制面自己承认「我现在不知道它怎么样了」。
 *
 * 三条铁律：
 *   1. 不重试 —— 重试等于把同一份副作用再放一遍；
 *   2. 不释放 inflight —— 活还在节点上，联系上了要接着等；
 *   3. 不计入 attempt —— 失联不是这次尝试的错。
 */
function markSuspect(localId, info, s, contact) {
  info.suspectSince = info.suspectSince || Date.now();
  info.suspectReason = contact.reason;
  if (s.status === 'suspect') return;
  s.status = 'suspect';
  s.suspect_since = info.suspectSince;
  s.suspect_reason = contact.reason;
  // 让它自己变清楚，但不能无限等：把「下次该动手的最早时刻」先算出来写进日志，
  // 人看日志就知道这是打算等，还是马上要取消（而不是「它怎么一直黄着」）。
  const decision = decideSuspect({
    contact,
    task: tasks.find((t) => t.id === localId),
    startedAt: s.started_at,
    suspectSince: info.suspectSince,
    retryOnSuspect: retryOnSuspectPlan || taskOf(localId).retry_on_suspect === true,
  });
  info.deadline = decision.deadline_ms;
  save();
  // 两件事必须同时说清：失联不是失败（不会无故重跑），以及什么时候才会动手。
  // 只说前者会变成「一直黄着没人管」，只说后者会让人以为它已经被判成坏了。
  log('suspect ' + localId + ' — ' + describeSuspect(contact) + '; not a failure, no retry unless the plan opts in' +
    (decision.deadline_ms ? '; policy ' + SUSPECT_POLICY + ', escalate after ' + new Date(decision.deadline_ms).toISOString() : '; policy ' + SUSPECT_POLICY + ', no deadline (waiting)'));
}

/** 台账 localId → 计划任务（找不到就返回空对象，绝不让判定因为查表失败而崩）。 */
function taskOf(localId) {
  return tasks.find((t) => t.id === localId) || {};
}

/** 重新联系上了：把「不知道」改回「在跑」。s 已经进终态时什么都不做。 */
function clearSuspect(localId, info, s) {
  if (!info.suspectSince) return;
  const wasFor = Math.round((Date.now() - info.suspectSince) / 1000);
  info.suspectSince = null;
  info.suspectReason = null;
  // 恢复之后取消尝试的计数必须归零：不然下次再失联时一上来就是第 3 次。
  info.reclaimAt = 0;
  info.reclaimTries = 0;
  info.deadline = null;
  if (s.status === 'suspect') {
    s.status = 'running';
    s.suspect_since = null;
    s.suspect_reason = null;
    save();
    log('recovered ' + localId + ' — contact restored after ' + wasFor + 's suspect, still running');
  }
}

/** 这次失败是节点「答了话」，还是根本没连上？前者带 HTTP 状态码，后者是 status 0。 */
function errIsNodeAnswer(err) {
  return /^gateway \d{3}:/i.test(String((err && err.message) || ''));
}

/**
 * 节点明确说「我没有这条任务」。
 *
 * 必须是 task_not_found，不能是 no_route —— 后者说明节点跑的是旧代码或地址配错，
 * 那是配置问题，重排只会让它再失败一次，看不出真相。
 */
function errForgotten(err) {
  const m = String((err && err.message) || '');
  return /^gateway 404:/i.test(m) && /task_not_found/.test(m);
}

/** 台账里记一笔升级，界面与日志共用同一句话。 */
function recordPolicy(s, action, decision) {
  s.suspect_policy = Array.isArray(s.suspect_policy) ? s.suspect_policy : [];
  // 同一个动作不要每个轮询都写一行：只写动作变化或距上次超过 30s 的那次。
  const last = s.suspect_policy[s.suspect_policy.length - 1];
  const at = Date.now();
  if (last && last.action === action && last.reason === decision.reason && at - last.at < 30000) return false;
  s.suspect_policy.push({ at, action, reason: decision.reason, detail: decision.detail || '', age_ms: decision.age_ms || 0 });
  if (s.suspect_policy.length > 40) s.suspect_policy = s.suspect_policy.slice(-40);
  return true;
}

/**
 * 失联之后按阶梯动作。判定在 lease.mjs 的纯函数里，这里只负责执行与记账。
 *
 * 顺序不可换：先看「节点是不是根本没有这条任务」（有证据，重排安全），
 * 再看「还在预算内吗」（等），最后才是取消/放弃。任何一步跳过都会变成
 * 「没证据也敢重跑」或「永远挂着不结束」。
 */
async function applySuspectPolicy(localId, info, s, contact, evidence) {
  const task = taskOf(localId);
  const decision = decideSuspect({
    contact,
    task,
    startedAt: s.started_at,
    suspectSince: info.suspectSince,
    evidence,
    retryOnSuspect: retryOnSuspectPlan || task.retry_on_suspect === true,
  });
  if (decision.action === 'wait') {
    // 只记一次，别把每个轮询都写成一行 —— 但第一次必须记：人要能看见
    // 「现在在等，等到什么时候」，否则失联就变成没有任何输出了。
    if (recordPolicy(s, 'wait', decision)) {
      save();
      log('suspect-policy ' + localId + ' -> wait (' + decision.reason + '): ' +
        (decision.detail || 'waiting for evidence'));
    }
    return;
  }

  if (decision.action === 'requeue') {
    const maxAttempts = task.max_attempts || MAX_ATTEMPTS;
    if (s.attempts >= maxAttempts) {
      // 节点反复忘记同一条任务：重排已经在空转，停下来照实说不知道。
      endOrphaned(localId, info, s, decision, 'node forgot the task and attempts are exhausted');
      return;
    }
    recordPolicy(s, 'requeue', decision);
    inflight.delete(localId);
    s.status = 'pending';
    s.next_attempt_at = Date.now() + protoBackoff(s.attempts);
    s.suspect_since = null;
    s.suspect_reason = null;
    s.gateway_task_id = null;
    s.lease_token = null;
    save();
    log('suspect-policy ' + localId + ' -> requeue (' + decision.reason + '): ' +
      (decision.detail || '') + '; retry in ' + protoBackoff(s.attempts) + 'ms');
    return;
  }

  // reclaim：请节点把任务停掉。取消是幂等的，而且取消之后状态就是已知的
  // ——「我们停了它」比「也许还在跑」诚实。
  const now = Date.now();
  if (info.reclaimAt && now - info.reclaimAt < RECLAIM_RETRY_MS) return;
  info.reclaimAt = now;
  info.reclaimTries = (info.reclaimTries || 0) + 1;
  recordPolicy(s, 'reclaim', decision);
  try {
    const r = await gw.cancelTask(info.gatewayTaskId);
    if (r && r.note === 'already_terminal') {
      // 节点说它早就结束了：那不是「不知道」，是「它跑完了但我没收到」。
      // 老老实实把结果取回来判一次，比直接标 orphaned 有用得多。
      await adoptTerminal(localId, info, s, task);
      return;
    }
    inflight.delete(localId);
    s.status = 'cancelled';
    s.error = 'suspect_reclaimed: ' + (decision.detail || decision.reason);
    s.finished_at = Date.now();
    s.suspect_since = null;
    s.suspect_reason = null;
    save();
    log('suspect-policy ' + localId + ' -> cancelled (' + decision.reason +
      '): asked the node to stop it, so the state is known again');
    return;
  } catch (err) {
    const why = String((err && err.message) || err).slice(0, 160);
    if (info.reclaimTries >= MAX_RECLAIM) {
      endOrphaned(localId, info, s, decision, 'reclaim failed ' + info.reclaimTries + 'x: ' + why);
    } else {
      save();
      log('suspect-policy ' + localId + ' -> reclaim failed (' + info.reclaimTries + '/' + MAX_RECLAIM +
        '): ' + why + '; will try again in ' + RECLAIM_RETRY_MS + 'ms');
    }
  }
}

/** 节点说它已经结束了：把结果取回来走正常判定，不猜。 */
async function adoptTerminal(localId, info, s, task) {
  let row = null;
  let result = {};
  try {
    row = await gw.getTask(info.gatewayTaskId);
  } catch {
    /* 取不到就按 failed 记账，下面 verdict 会写清原因 */
  }
  try {
    result = await gw.getResult(info.gatewayTaskId);
  } catch {
    /* 同上 */
  }
  inflight.delete(localId);
  const status = (row && row.status) || (result && result.status) || 'failed';
  const text = (result && result.text) || '';
  const verdict = status === 'completed' ? validate(task, text) : { ok: false, note: 'gateway status ' + status };
  log('suspect-policy ' + localId + ' -> adopt terminal (' + status + '): the node had already finished it');
  applyOutcome(task, s, { status, text, error: (result && result.error) || null, duration_ms: (result && result.duration_ms) || null }, verdict);
}

/** 最后的动作：照实说「我们不知道」。绝不写 failed —— failed 声称我们知道了结果。 */
function endOrphaned(localId, info, s, decision, why) {
  recordPolicy(s, 'orphan', { ...decision, action: 'orphan', reason: 'unrecoverable', detail: why });
  inflight.delete(localId);
  s.status = 'orphaned';
  s.error = 'orphaned: ' + why;
  s.finished_at = Date.now();
  s.suspect_since = null;
  s.suspect_reason = null;
  save();
  log('suspect-policy ' + localId + ' -> orphaned: ' + why + ' (not failed — we do not know the outcome)');
}

/**
 * 收结果。`only` 为 null 表示全量核对（兜底用），否则只查这几个本地任务
 * ——事件里带了 task_id，没必要为了一条事件去查全部在飞任务。
 */
async function harvest(only = null) {
  for (const [localId, info] of [...inflight.entries()]) {
    if (only && !only.has(localId)) continue;
    const task = tasks.find((t) => t.id === localId);
    const s = ledger.get(localId);
    let row;
    try {
      row = await gw.getTask(info.gatewayTaskId);
      info.lastSeen = Date.now();
      info.lastStatus = row.status;
      if (row.lease_token) s.lease_token = row.lease_token;
      // 远端节点建的 worktree 只有节点知道路径，随每次核对抄回台账，
      // observe/debug 才能告诉人「这次改动的分支在哪」。
      if (row.worktree_path && (!s.worktree || s.worktree.path !== row.worktree_path)) {
        s.worktree = { path: row.worktree_path, branch: row.worktree_branch, repo: row.worktree_repo };
        save();
      }
    } catch (err) {
      // 联系不上时唯一正确的动作是「再等等」，不是重试。判定交给纯函数，
      // 这里的职责只是把结论写进台账并让日志说清原因。
      //
      // 但「等」要分两种：节点没答话（网络）和节点答了「我没有这条任务」。
      // 后者不是网络问题，是节点自己作证「这里没有活」，所以可以重排 ——
      // 没有执行就没有副作用可重放，这条证据让自动策略第一次有了确定的依据。
      const contact = assessContact({ lastSeenMs: info.lastSeen, row: null });
      const answered = errIsNodeAnswer(err);
      const forgotten = errForgotten(err);
      // 节点说「我没有这条任务」是一份当场就成立的证据，不该等 45 秒的
      // 「联系不上」计时器攒够 —— 它答了话，只是答的是「这里没活」。
      // 所以这里把这种情形也当成 suspect 处理（仅用于走升级阶梯），
      // 让 requeue 立刻发生；状态本身由阶梯决定，不由计时器决定。
      const effective = contact.state === 'suspect'
        ? contact
        : forgotten
          ? { state: 'suspect', reason: 'node_forgot_task', age_ms: 0, detail: 'node answered task_not_found', fence: 'contact' }
          : contact;
      if (effective.state === 'suspect') {
        markSuspect(localId, info, s, effective);
        await applySuspectPolicy(localId, info, s, effective, { reachable: answered, forgotten });
      }
      log('poll-error ' + localId + ': ' + (contact.state === 'suspect' ? describeSuspect(contact) + ' — ' : '') +
        String((err && err.message) || err).slice(0, 120));
      continue;
    }

    // 联系上了：区分「它还在跑」与「它活着但 worker 不动了」。后者说明
    // 节点进程没死、活卡住了，比网络断开更值得让人看一眼。
    const contact = assessContact({ lastSeenMs: info.lastSeen, row });
    if (contact.state === 'suspect') {
      markSuspect(localId, info, s, contact);
      // 节点活着、只是 worker 不动了：这是 reclaim 最可能成功的场合。
      await applySuspectPolicy(localId, info, s, contact, { reachable: true, forgotten: false });
      // 策略可能已经把这条任务判成 orphaned/cancelled，那就不该继续往下走。
      if (!inflight.has(localId)) continue;
    } else {
      clearSuspect(localId, info, s);
    }

    if (!['verifying', 'completed', 'failed', 'cancelled'].includes(row.status)) continue;

    let result = {};
    try {
      result = await gw.getResult(info.gatewayTaskId);
    } catch {
      /* 结果取不到就当作空文本，交给谓词判定 */
    }
    const outcome = {
      status: row.status,
      text: result.text || '',
      error: result.error || null,
      duration_ms: result.duration_ms || null,
    };

    // 节点跑完、等判定：谓词在控制面跑，结论回写节点，再由 applyOutcome 统一处理
    // 重试/终止——重试策略只有一处实现，本地与远端不会漂移。
    if (row.status === 'verifying') {
      const verdict = validate(task, outcome.text);
      s.status = 'verifying';
      s.validation = 'pending: ' + verdict.note;
      save();
      try {
        await gw.resolveVerification(info.gatewayTaskId, {
          verdict: verdict.ok ? 'completed' : 'failed',
          reason: verdict.note,
        });
      } catch (err) {
        // 回写失败就留在 inflight，下一轮再试：判定不能丢，否则任务永远卡在 verifying。
        log('verdict-write-failed ' + localId + ': ' + String((err && err.message) || err).slice(0, 140));
        continue;
      }
      inflight.delete(localId);
      log('verify ' + localId + ' — ' + verdict.note);
      applyOutcome(task, s, { ...outcome, status: verdict.ok ? 'completed' : 'failed' }, verdict);
      continue;
    }

    inflight.delete(localId);
    const verdict = row.status === 'completed'
      ? validate(task, outcome.text)
      : { ok: false, note: 'gateway status ' + row.status };
    applyOutcome(task, s, outcome, verdict);
  }
}

/**
 * 本机运行时需要 LLM 桥。Windows 上注册自启动的方式全被拒（注册表和启动
 * 文件夹都写不进去），所以编排器自己把它拉起来：先探端口，没有就 detached 起。
 */
async function ensureBridge() {
  const host = '127.0.0.1';
  const port = int('DSH_LLM_PORT', 8899);
  const probe = () => new Promise((resolve) => {
    import('node:net').then(({ default: net }) => {
      const sock = net.connect({ host, port });
      const done = (ok) => {
        try {
          sock.destroy();
        } catch {
          /* 已经断了 */
        }
        resolve(ok);
      };
      sock.setTimeout(2000);
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
      sock.once('timeout', () => done(false));
    }).catch(() => resolve(false));
  });
  // 用 TCP 探测而不是 HTTP 200：上游对 /v1/models 返回 404，HTTP 判据会误报。
  if (await probe()) return 'already-running';

  log('llm bridge absent, starting ' + BRIDGE_SCRIPT);
  const child = spawn(process.execPath, [BRIDGE_SCRIPT], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();

  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    if (await probe()) return 'started';
  }
  return 'start-failed';
}

/** 重启后重新接管在飞任务：只轮询，绝不重提交。 */
async function rehydrate() {
  for (const t of tasks) {
    const s = ledger.get(t.id);
    // suspect 也要接管：它意味着「上一个控制面进程失联时它还没结束」。
    // 不接管的话这条任务既不会被核对也不会被派发，只能干等到计划超时。
    if (s.status !== 'submitted' && s.status !== 'running' && s.status !== 'suspect') continue;
    if (!s.gateway_task_id) {
      s.status = 'pending';
      s.next_attempt_at = 0;
      log('rehydrate ' + t.id + ': no gateway id, requeue');
      continue;
    }
    // 重启后给一个完整的窗口再判失联：控制面自己的「上次联系时间」在重启时
    // 已经丢了，拿开始时间当依据会让每条在飞任务一上来就 suspect。
    inflight.set(t.id, {
      gatewayTaskId: s.gateway_task_id,
      submittedAt: s.started_at || Date.now(),
      lastSeen: Date.now(),
      lastStatus: s.status,
      suspectSince: null,
      suspectReason: null,
    });
    log('rehydrate ' + t.id + ' -> ' + s.gateway_task_id + ' (still in flight, adopting)');
  }
  save();
}

async function run() {
  log('plan ' + planId + ': ' + tasks.length + ' tasks, max_concurrency ' + maxConcurrency);
  await rehydrate();
  const needsBridge = tasks.some((t) => isLocalRuntime(runtimeOf(t)) && runtimeOf(t) !== 'local_shell');
  if (needsBridge) log('llm bridge: ' + (await ensureBridge()));
  const deadline = Date.now() + (plan.max_runtime_s || 2400) * 1000;

  // 订阅节点事件：任务跑完立刻知道，不必等下一次轮询。
  // 连不上不影响正确性 —— 退化成轮询而已，所以这里不阻塞、不报错退出。
  // ORCHESTRATOR_EVENTS=off 可以强制走轮询，用于排障与 A/B 对比。
  const eventsEnabled = str('ORCHESTRATOR_EVENTS', 'on') !== 'off';
  if (eventsEnabled) eventBus = connectEvents(gw, {
    log,
    onEvent: (ev) => {
      const localId = localIdOf(ev.data && ev.data.task_id);
      if (!localId) return; // 不是我们在等的任务
      dirty.add(localId);
      wakeLoop();
    },
  });
  const busState = () => (eventBus ? eventBus.state() : { connected: false });

  while (!allTerminal(tasks, state)) {
    if (Date.now() > deadline) {
      log('plan deadline exceeded, stopping');
      // 墙钟用完时还在飞的任务不能就这么留在 running/suspect 里：计划一旦
      // 结束就没人再推进它们了。照实记 orphaned（我们不知道结果），
      // 而不是 failed（那等于替节点宣布它坏了）。
      for (const t of tasks) {
        const st = ledger.get(t.id);
        if (st.status === 'completed' || st.status === 'failed' || st.status === 'cancelled' || st.status === 'orphaned') continue;
        st.status = 'orphaned';
        st.error = 'plan_deadline_exceeded: the plan ran out of wall clock while this task was still in flight';
        st.finished_at = Date.now();
        log('orphaned ' + t.id + ': plan deadline exceeded');
      }
      save();
      break;
    }
    const blocked = blockedReason(tasks, state);
    if (blocked && inflight.size === 0 && readyTasks(tasks, state).length === 0) {
      log('deadlock: ' + blocked);
      for (const t of tasks) {
        const s = ledger.get(t.id);
        if (s.status === 'pending') {
          s.status = 'cancelled';
          s.error = 'blocked: ' + blocked;
        }
      }
      save();
      break;
    }

    const ready = readyTasks(tasks, state);
    for (const t of ready) {
      if (inflight.size >= maxConcurrency) break;
      await dispatch(t);
    }

    if (inflight.size > 0) {
      // 三种情形要分开，混在一起会退化成「很久才看一眼」：
      //   事件流可用 → 等事件（最长等到兜底超时），只核对事件点到的任务
      //   没有事件流 → 每次醒来都全量核对，这就是原来的轮询节奏
      //   到兜底时间 → 全量核对一次，防止丢了事件后任务被永远遗忘
      const live = busState().connected;
      await waitActivity(live ? SAFETY_POLL_MS : POLL_MS);
      const ids = [...dirty];
      dirty.clear();
      const overdue = Date.now() - lastSafetyPoll >= SAFETY_POLL_MS;
      if (!live || overdue) {
        lastSafetyPoll = Date.now();
        await harvest(null); // 全量
      } else if (ids.length) {
        await harvest(new Set(ids)); // 只查事件涉及的任务
      }
    } else if (ready.length === 0) {
      await waitActivity(POLL_MS);
    }
  }

  if (eventBus) {
    const st = busState();
    log('events: ' + st.delivered + ' received, ' + st.reconnects + ' reconnects, last seq ' + st.lastSeq);
    eventBus.close();
  }

  const counts = tally(tasks, state);
  // 一个任务「跑完了」只有一种样子：completed。cancelled（上游死了）、orphaned
  // （我们不知道结果）、suspect 都不算成功 —— 否则计划超时也会打出 SUCCEEDED，
  // 把「什么都没做完」当成通过。
  const bad = tasks.filter((t) => ledger.get(t.id).status !== 'completed');
  console.log('');
  console.log('==== PLAN ' + planId + ' ' + (bad.length === 0 ? 'SUCCEEDED' : 'FAILED') + ' ====');
  console.log(JSON.stringify(counts));
  for (const t of tasks) {
    const s = ledger.get(t.id);
    const policy = Array.isArray(s.suspect_policy) && s.suspect_policy.length
      ? '  policy=' + s.suspect_policy[s.suspect_policy.length - 1].action
      : '';
    console.log('  ' + t.id.padEnd(14) + s.status.padEnd(11) + 'agent=' + (s.agent || '-').padEnd(9) + 'attempts=' + s.attempts +
      policy +
      (s.validation ? '  ' + s.validation : '') +
      (s.error ? '  ERROR: ' + String(s.error).slice(0, 100) : ''));
  }
  process.exitCode = bad.length > 0 ? 1 : 0;
}

function showStatus() {
  console.log('plan ' + planId + ' state=' + ledger.path);
  console.log(JSON.stringify(tally(tasks, state)));
  for (const t of tasks) {
    const s = ledger.get(t.id);
    // agent 只对真正起 ACP 会话的运行时存在；shell 任务打 '-' 而不是编一个名字出来。
    console.log('  ' + t.id.padEnd(14) + s.status.padEnd(11) + 'gw=' + (s.gateway_task_id || '-') +
      '  agent=' + (s.agent ? s.agent + ' (' + (s.agent_profile || t._agent_profile || '-') + ')' : '-'));
  }
}


if (cmd === 'status') showStatus();
else if (cmd === 'run' || cmd === 'resume') await run();
else fail('unknown command: ' + cmd);
