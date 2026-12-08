/**
 * 计划（plan）的纯逻辑：载入、图校验、路由、就绪判定。
 *
 * 这里一个 LLM 都不调。依赖是否满足、任务该去哪个节点，全部是普通代码，
 * 因为这两件事错了会整盘错，而 LLM 是最不该被信任的那一环。
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadCliAgents, isCliRuntime, cliAgentName } from './cli-agents.mjs';

// 路由词表：出现即计一票，谁票多去哪边，打平留本地（少一跳）。
export const MAC_MARKERS = [
  '/users/', 'macos', 'osascript', 'launchctl', 'xcrun', 'brew ', 'sw_vers',
  'finder', 'safari', 'xcode', 'hdiutil', 'codesign', 'pbpaste', 'pbcopy',
  'keychain', 'mdfind', 'diskutil', '/applications/',
];
export const WIN_MARKERS = [
  'c:\\', 'powershell', 'cmd.exe', 'registry', 'hkey_', 'wmi', 'windows',
  '\\users\\', '.exe', 'dsh.cmd',
];

// orphaned 是第四个终态：失联超预算、连取消都要不回来。它必须能收尾（否则计划
// 永远挂到墙钟预算用完），又不能写成 failed（failed 声称我们知道了结果，而我们并不知道）。
// 两者的区别在于：failed 是「它坏了」，orphaned 是「我们不知道，且无法再知道」。
export const TERMINAL_STATUS = new Set(['completed', 'failed', 'cancelled', 'orphaned']);
export const LOCAL_RUNTIMES = new Set(['local_dsh', 'local_shell']);

/** 读计划文件，顺带做旧字段兼容（id -> task_id）。 */
export function readPlan(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const doc = JSON.parse(raw);
  for (const t of doc.tasks || []) {
    if (t.id && t.task_id === undefined) {
      t.task_id = t.id;
      delete t.id;
    }
  }
  return doc;
}

/**
 * 交给协议层校验；协议层缺失时退化为只检查基本结构。
 * 返回 { ok, plan, errors }，不抛异常——调用方决定怎么退出。
 */
export function validatePlan(doc, proto) {
  // 容忍两种调用形态：协议模块对象 {parse}，或裸的 parse 函数本身。
  // 两种写法在仓库里都出现过，而传错形态不会报错 —— 它静默降级成结构性检查，
  // 于是「协议 strict 校验」变成一句空话（这条坑是 2026-12-08 重构时踩出来的）。
  if (typeof proto === 'function') proto = { parse: proto };
  if (!proto || typeof proto.parse !== 'function') {
    const errors = [];
    if (!Array.isArray(doc.tasks) || doc.tasks.length === 0) errors.push({ path: '/tasks', message: 'missing or empty' });
    for (const t of doc.tasks || []) {
      if (!t.task_id) errors.push({ path: '/tasks', message: 'task without task_id' });
      if (!t.prompt) errors.push({ path: '/tasks/' + t.task_id, message: 'task without prompt' });
    }
    if (errors.length) return { ok: false, plan: null, errors, degraded: true };
    return { ok: true, plan: withInternalIds(doc), errors: [], degraded: true };
  }
  const res = proto.parse('plan', doc, { strict: true });
  if (!res.ok) return { ok: false, plan: null, errors: res.errors, warnings: res.warnings };
  return { ok: true, plan: withInternalIds(res.value), errors: [], warnings: res.warnings };
}

/**
 * 内部台账按 id 索引（就是 task_id），协议字段原样保留。
 * 单独导出是因为观察层不校验也必须拿到 id —— 它只能调这一个，不许再手抄一遍循环。
 */
export function attachTaskIds(plan) {
  for (const t of plan.tasks || []) t.id = t.task_id || t.id;
  return plan;
}
const withInternalIds = attachTaskIds;

/** 派发之前先拒掉环和悬空依赖，避免跑到一半才死锁。 */
export function checkGraph(tasks) {
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length) throw new Error('duplicate task ids in plan');
  for (const t of tasks) {
    for (const d of t.depends_on || []) {
      if (!ids.has(d)) throw new Error('task ' + t.id + ' depends on unknown task ' + d);
    }
  }
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map(tasks.map((t) => [t.id, WHITE]));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const stack = [];
  const visit = (id) => {
    const c = color.get(id);
    if (c === BLACK) return;
    if (c === GRAY) throw new Error('dependency cycle: ' + [...stack, id].join(' -> '));
    color.set(id, GRAY);
    stack.push(id);
    for (const d of byId.get(id).depends_on || []) visit(d);
    stack.pop();
    color.set(id, BLACK);
  };
  for (const t of tasks) visit(t.id);
}

/**
 * route:"auto" 的账号路由结果，纯字符串规则。
 * 返回 { runtime, reason }，reason 会打印出来，方便追问为什么去了那台机器。
 */
export function routeTask(task) {
  // 显式写了 CLI agent 就是显式：affinity 说的是「去哪台机器」，而 cli:xxx 说的是
  // 「用哪个适配器」。让 affinity 覆盖它等于把计划里明写的运行时静默换掉。
  if (isCliRuntime(task.runtime)) return { runtime: task.runtime, reason: 'explicit cli agent in plan' };
  if (task.affinity === 'mac') return { runtime: 'dsh_next', reason: 'plan declares affinity=mac' };
  if (task.affinity === 'windows') return { runtime: 'local_dsh', reason: 'plan declares affinity=windows' };
  if (task.runtime && task.runtime !== 'auto') return { runtime: task.runtime, reason: 'explicit runtime in plan' };
  const text = String(task.prompt || '').toLowerCase();
  const macHits = MAC_MARKERS.filter((m) => text.includes(m));
  const winHits = WIN_MARKERS.filter((m) => text.includes(m));
  if (macHits.length > winHits.length) return { runtime: 'dsh_next', reason: 'mac markers: ' + macHits.join(',') };
  if (winHits.length > macHits.length) return { runtime: 'local_dsh', reason: 'windows markers: ' + winHits.join(',') };
  return { runtime: 'local_dsh', reason: 'no platform markers, stay local (cheaper hop)' };
}

export function isLocalRuntime(rt) {
  return LOCAL_RUNTIMES.has(rt);
}

/**
 * runtime 是声明表里的名字，schema 只能保证它是 "cli:<小写名>" 的形状。
 * 名字有没有被声明过，只有装载层看得见（cli-agents.json 是数据，不是代码）。
 * 放在装载层而不是派发前：拼错的 runtime 应该在「计划能不能运行」这一步就被拒，
 * 而不是跑到一半把一个任务烧成 cli_agent_not_installed。
 */
export function checkRuntimes(tasks, registry) {
  const asked = (tasks || []).filter((t) => isCliRuntime(t && t.runtime));
  if (!asked.length) return [];
  let reg = registry;
  if (!reg) {
    // 声明表本身坏了（JSON 写坏、占位符拼错）也是「计划不能跑」的一种，
    // 必须变成一条装载错误，而不是在 loadPlan 里抛栈。
    try {
      reg = loadCliAgents();
    } catch (err) {
      return [{ path: '/runtime', message: 'cli agents: ' + String((err && err.message) || err) }];
    }
  }
  const known = new Set(Object.keys((reg && reg.agents) || {}));
  const errors = [];
  for (const [i, t] of asked.entries()) {
    const idx = (tasks || []).indexOf(t);
    const name = cliAgentName(t.runtime);
    if (known.has(name)) continue;
    const where = known.size ? [...known].join(', ') : 'none — cli-agents.json is missing or empty';
    errors.push({ path: '/tasks/' + idx + '/runtime', message: 'unknown cli agent "' + name + '" (declared: ' + where + ')' });
  }
  return errors;
}

/** 纯图逻辑：依赖全 completed 且不在退避等待中，才算就绪。 */
export function readyTasks(tasks, state) {
  const out = [];
  for (const t of tasks) {
    const s = state.tasks[t.id];
    if (!s || s.status !== 'pending') continue;
    if (Date.now() < (s.next_attempt_at || 0)) continue;
    const unmet = (s.depends_on || []).filter((d) => state.tasks[d] && state.tasks[d].status !== 'completed');
    if (unmet.length === 0) out.push(t);
  }
  return out;
}

/** 有任务永远起不来时说明原因，供死锁判定使用。 */
export function blockedReason(tasks, state) {
  for (const t of tasks) {
    const s = state.tasks[t.id];
    if (!s || s.status !== 'pending') continue;
    for (const d of s.depends_on || []) {
      const ds = state.tasks[d];
      if (!ds) return 'unknown dependency ' + d + ' for ' + t.id;
      if (ds.status === 'failed' || ds.status === 'cancelled' || ds.status === 'orphaned') {
        return 'dependency ' + d + ' ended ' + ds.status + ' for ' + t.id;
      }
    }
  }
  return null;
}

export function allTerminal(tasks, state) {
  return tasks.every((t) => TERMINAL_STATUS.has(state.tasks[t.id] && state.tasks[t.id].status));
}

export function tally(tasks, state) {
  const counts = {};
  for (const t of tasks) {
    const st = (state.tasks[t.id] && state.tasks[t.id].status) || '?';
    counts[st] = (counts[st] || 0) + 1;
  }
  return counts;
}

/** 单个任务已花/花了多少时间；没开始就是 null（不是 0）。 */
export function elapsedMs(s, now = Date.now()) {
  if (!s || !s.started_at) return null;
  return (s.finished_at || now) - s.started_at;
}

/**
 * 按实测耗时找最长依赖链。
 * 一个计划跑完，墙钟由这条链决定，不由任务数决定——所以它是「为什么慢」
 * 的第一手答案，观察层（CLI 与 Web 控制台）必须都基于同一个实现。
 */
export function criticalPath(tasks, state, now = Date.now()) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map();
  const dur = (id) => elapsedMs((state.tasks || {})[id], now) || 0;
  const best = (id, seen) => {
    if (memo.has(id)) return memo.get(id);
    if (seen.has(id)) return { len: 0, chain: [] };
    seen.add(id);
    let top = { len: 0, chain: [] };
    const node = byId.get(id);
    for (const d of (node && node.depends_on) || []) {
      const r = best(d, seen);
      if (r.len > top.len) top = r;
    }
    seen.delete(id);
    const out = { len: top.len + dur(id), chain: [...top.chain, id] };
    memo.set(id, out);
    return out;
  };
  let win = { len: 0, chain: [] };
  for (const t of tasks) {
    const r = best(t.id, new Set());
    if (r.len > win.len) win = r;
  }
  return win;
}

/**
 * 一次运行的整体读数：墙钟、任务耗时之和、并行度、重试、失败。
 *
 * speedup < 1.15 有两种完全不同的原因，这里把两种都标出来：真的没并行
 * （看 max_concurrency / 依赖），或者被重试退避串起来了（设计行为）。
 */
export function runStats(tasks, state, now = Date.now()) {
  const st = state.tasks || {};
  const rows = tasks.map((t) => ({ id: t.id, s: st[t.id] || {}, plan: t }));
  const durations = rows
    .map((r) => ({ id: r.id, ms: elapsedMs(r.s, now) || 0, status: r.s.status }))
    .filter((x) => x.ms > 0)
    .sort((a, b) => b.ms - a.ms);
  const sumMs = durations.reduce((a, b) => a + b.ms, 0);
  const stamps = rows.flatMap((r) => [r.s.started_at, r.s.finished_at].filter(Boolean));
  const wallMs = stamps.length ? Math.max(...stamps) - Math.min(...stamps) : 0;
  const speedup = wallMs > 0 ? sumMs / wallMs : 0;
  const retries = rows.filter((r) => (r.s.attempts || 0) > 1).map((r) => r.id + ' x' + r.s.attempts);
  const failures = rows.filter((r) => r.s.status === 'failed');
  const cancelled = rows.filter((r) => r.s.status === 'cancelled');
  // orphaned 单列一类：它既不是失败（不知道结果），也不是取消（我们有主动去停）。
  const orphaned = rows.filter((r) => r.s.status === 'orphaned');
  const final = rows.length > 0 && rows.every((r) => TERMINAL_STATUS.has(r.s.status));
  return {
    wall_ms: wallMs,
    sum_ms: sumMs,
    speedup,
    final,
    durations,
    slowest: durations.slice(0, 3),
    retries,
    retriesAny: retries.length > 0,
    failures,
    cancelled,
    orphaned,
    isolated: rows.filter((r) => r.s.worktree),
  };
}

/** 计划没有 plan_id 时用文件名，保证台账路径稳定。 */
export function planIdOf(plan, file) {
  return plan.plan_id || path.basename(file, '.json');
}

/**
 * 已读进内存的计划对象：协议 strict + 图校验 + 内部 id，一次判完。
 *
 * 顺序是契约：schema 是 additionalProperties:false，内部 id 必须在它之后补；
 * 环与悬空依赖 schema 管不到，只有图这一层看得见。
 * 手上有 doc 的调用方（SDK 的 validate / writePlan）也走这里，不许自己先补 id 再校验。
 *
 * 返回 { ok, stage, plan, tasks, errors, warnings, degraded }，stage ∈ 'ok'|'schema'|'graph'。
 */
export function checkPlanDoc(doc, opts = {}) {
  const res = validatePlan(doc, opts.parse);
  const warnings = res.warnings || [];
  if (!res.ok) {
    return { ok: false, stage: 'schema', plan: null, tasks: [], errors: res.errors || [], warnings, degraded: !!res.degraded };
  }
  const plan = res.plan;
  const tasks = plan.tasks || [];
  try {
    checkGraph(tasks);
  } catch (err) {
    return {
      ok: false, stage: 'graph', plan, tasks,
      errors: [{ path: '/tasks', message: String((err && err.message) || err) }], warnings, degraded: !!res.degraded,
    };
  }
  const rtErrors = checkRuntimes(tasks, opts.registry);
  if (rtErrors.length) {
    return { ok: false, stage: 'runtime', plan, tasks, errors: rtErrors, warnings, degraded: !!res.degraded };
  }
  return { ok: true, stage: 'ok', plan, tasks, errors: [], warnings, degraded: !!res.degraded };
}

/**
 * 计划装载：一个计划从文件到「可以开跑」的全部判断，只有这一处实现。
 *
 * 顺序是契约，不是风格：
 *   1. readPlan     —— 旧字段兼容（id -> task_id）；
 *   2. 协议 strict  —— schema 是 additionalProperties:false，内部 id 必须在它之后补；
 *   3. checkGraph   —— 环与悬空依赖 schema 管不到，只有这一层看得见；
 *   4. planIdOf     —— 校验通过之后才谈「这份计划叫什么」。
 * 任何一步漏掉，坏计划在界面上看起来就是可执行的：控制台曾经只校验 schema 不校验图，
 * 一个带环的计划在列表里显示正常、点「运行」才死锁。
 *
 * 返回 { ok, stage, id, file, doc, plan, tasks, errors, warnings }，不抛异常 ——
 * 调用方各自决定怎么退出（CLI exit 2 / HTTP 4xx / 控制台标红）。
 *   stage: 'ok' | 'read' | 'schema' | 'graph'
 */
export function loadPlan(file, opts = {}) {
  const parse = opts.parse;
  const idOf = (doc) => {
    try {
      return planIdOf(doc, file);
    } catch {
      return path.basename(String(file), '.json');
    }
  };
  let doc;
  try {
    doc = readPlan(file);
  } catch (err) {
    return {
      ok: false, stage: 'read', id: idOf(null), file, doc: null, plan: null, tasks: [],
      errors: [{ path: '/', message: String((err && err.message) || err) }], warnings: [],
    };
  }
  const res = checkPlanDoc(doc, { parse, registry: opts.registry });
  const warnings = res.warnings;
  if (!res.ok) {
    return { ok: false, stage: res.stage, id: idOf(res.plan || doc), file, doc, plan: res.plan, tasks: res.tasks, errors: res.errors, warnings };
  }
  return { ok: true, stage: 'ok', id: idOf(res.plan), file, doc, plan: res.plan, tasks: res.tasks, errors: [], warnings };
}

/** 校验错误压成一行，给终端与日志用（控制台另有结构化输出）。 */
export function describePlanErrors(errors, sep = '; ') {
  return (errors || []).map((e) => (e.path || '/') + ' ' + e.message).join(sep);
}
