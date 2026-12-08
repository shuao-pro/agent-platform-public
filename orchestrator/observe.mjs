#!/usr/bin/env node
/**
 * observe.mjs —— 控制面真正值钱的三件事。
 *
 * 决策层不做规划，规划是 LLM 的事。这个模块只补单一 agent 自己看不见的东西：
 *   1. progress  —— 并行任务的一张统一进度图
 *   2. pull      —— 产物从执行节点搬回本机
 *   3. debug     —— 跨任务合并时间线 + 失败归因
 *
 * 用法：
 *   node orchestrator/observe.mjs progress  <plan.json> [--watch] [--interval 1000]
 *   node orchestrator/observe.mjs pull      <plan.json>
 *   node orchestrator/observe.mjs artifacts <plan.json>
 *   node orchestrator/observe.mjs debug     <plan.json> [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../core/args.mjs';
import { STATE_DIR, ARTIFACT_DIR } from '../core/paths.mjs';
import { readPlan, planIdOf, TERMINAL_STATUS, criticalPath, elapsedMs, runStats } from '../core/plan.mjs';
import { clientFromEnv } from '../core/gateway-client.mjs';
import { artifactRoot, listPulled, pullArtifacts } from './artifact-pull.mjs';

const args = parseArgs(process.argv.slice(2));
const cmd = args.positional[0];
const planPath = args.positional[1];
const asJson = args.has('json');
const watch = args.has('watch');
const interval = args.num('interval', 1000);
const stateDir = args.get('state', STATE_DIR);

if (!cmd || !planPath) {
  console.error('usage: node observe.mjs progress|pull|artifacts|debug <plan.json>');
  process.exit(2);
}

const plan = readPlan(planPath);
const planId = planIdOf(plan, planPath);
const planTasks = plan.tasks || [];
for (const t of planTasks) if (!t.id) t.id = t.task_id;
const statePath = path.join(stateDir, planId + '.json');
const gw = clientFromEnv();

function loadState() {
  if (!fs.existsSync(statePath)) {
    console.error('no state for plan ' + planId + ' at ' + statePath);
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

const C = {
  reset: '\u001b[0m', dim: '\u001b[2m', bold: '\u001b[1m',
  green: '\u001b[32m', red: '\u001b[31m', yellow: '\u001b[33m',
  blue: '\u001b[36m', magenta: '\u001b[35m',
};
const paint = (s, c) => (process.stdout.isTTY ? c + s + C.reset : s);

const STATUS_STYLE = {
  pending: C.dim,
  submitted: C.blue,
  running: C.blue,
  // verifying 用洋红：它不是完成（绿）也不是失败（红），是「等验收」。
  verifying: C.magenta,
  // suspect 用黄：它不是红（失败），是「现在不知道」。把它染成失败色会
  // 训练人把「联系不上」当成「跑挂了」，而这两件事的处理完全相反。
  suspect: C.yellow,
  completed: C.green,
  failed: C.red,
  cancelled: C.yellow,
};

function fmtMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '-';
  ms = Math.round(ms);
  if (ms < 1000) return ms + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return m + 'm' + String(s).padStart(2, '0') + 's';
}

function bar(done, total, width = 28) {
  const filled = total ? Math.round((done / total) * width) : 0;
  return '[' + '#'.repeat(filled) + '.'.repeat(width - filled) + ']';
}

function renderProgress() {
  const st = loadState();
  const rows = planTasks.map((t) => ({ t, s: st.tasks[t.id] || {} }));
  const counts = {};
  for (const r of rows) counts[r.s.status] = (counts[r.s.status] || 0) + 1;
  const total = rows.length;
  const done = counts.completed || 0;
  const bad = (counts.failed || 0) + (counts.cancelled || 0);
  const live = (counts.running || 0) + (counts.submitted || 0);
  const awaiting = (counts.verifying || 0);
  // suspect 单独一列：它既不是 running（有把握）也不是 bad（已失败）。
  const unknown = counts.suspect || 0;

  const lines = [];
  lines.push(paint('plan ' + planId, C.bold) + '  ' + bar(done, total) + ' ' + done + '/' + total +
    (live ? '  ' + paint(live + ' running', C.blue) : '') +
    (awaiting ? '  ' + paint(awaiting + ' verifying', C.magenta) : '') +
    (unknown ? '  ' + paint(unknown + ' suspect', C.yellow) : '') +
    (bad ? '  ' + paint(bad + ' bad', C.red) : ''));

  const w = Math.max(...planTasks.map((t) => t.id.length), 4);
  const startAll = Math.min(...rows.map((r) => r.s.started_at || Infinity));
  const endAll = Math.max(...rows.map((r) => r.s.finished_at || (r.s.started_at ? Date.now() : 0)));
  if (Number.isFinite(startAll) && endAll > startAll) {
    const doneAll = rows.every((r) => TERMINAL_STATUS.has(r.s.status));
    lines.push(paint('wall ' + fmtMs(endAll - startAll) + (doneAll ? ' (final)' : ' (still running)'), C.dim));
  }
  lines.push('');
  for (const r of rows) {
    const color = STATUS_STYLE[r.s.status] || C.dim;
    const who = r.s.executor === 'windows' ? 'win' : r.s.executor === 'mac' ? 'mac' : '--';
    const deps = (r.t.depends_on || []).join(',') || '-';
    const att = r.s.attempts ? ' x' + r.s.attempts : '';
    let note = '';
    if (r.s.status === 'pending' && r.s.next_attempt_at > Date.now()) {
      note = ' retry in ' + fmtMs(r.s.next_attempt_at - Date.now());
    } else if (r.s.status === 'failed') {
      note = ' ' + String(r.s.error || '').slice(0, 60);
    } else if (r.s.status === 'verifying') {
      note = ' ' + String(r.s.validation || 'awaiting verdict').slice(0, 50);
    } else if (r.s.status === 'suspect') {
      // 说清「不知道多久了」和「是网络还是活卡住了」，这两件事的下一步不同。
      const forS = r.s.suspect_since ? ' ' + fmtMs(Date.now() - r.s.suspect_since) : '';
      note = ' ' + (r.s.suspect_reason || 'no contact') + forS + ' (not failed)';
    } else if (r.s.status === 'completed' && r.s.validation) {
      note = ' ' + String(r.s.validation).slice(0, 50);
    }
    // 隔离任务把分支名标出来：worktree 不自动合并，改动只在分支上，
    // 进度行里看不到分支名，事后就不知道该去哪找这次任务的产出。
    const wt = r.s.worktree && r.s.worktree.branch ? ' wt:' + r.s.worktree.branch : '';
    lines.push('  ' + paint((r.s.status || '?').padEnd(9), color) +
      ' ' + r.t.id.padEnd(w) + ' ' + paint(who, C.dim) + ' ' +
      fmtMs(elapsedMs(r.s)).padStart(7) + att.padEnd(4) + ' deps=' + deps.padEnd(12) +
      paint(note, C.dim) + paint(wt, C.dim));
  }

  const cp = criticalPath(planTasks, st);
  if (cp.chain.length) {
    lines.push('');
    lines.push(paint('critical path', C.dim) + ' ' + cp.chain.join(' -> ') + '  (' + fmtMs(cp.len) + ')');
  }
  return lines.join('\n');
}

async function doProgress() {
  if (!watch) {
    console.log(renderProgress());
    return;
  }
  const tick = () => {
    process.stdout.write('\u001b[H\u001b[2J');
    console.log(renderProgress());
    console.log(paint('watching ' + planId + ' every ' + interval + 'ms - ctrl+c to stop', C.dim));
  };
  tick();
  await new Promise((resolve) => {
    const id = setInterval(() => {
      tick();
      const st = loadState();
      if (planTasks.every((t) => TERMINAL_STATUS.has(st.tasks[t.id] && st.tasks[t.id].status))) {
        clearInterval(id);
        resolve();
      }
    }, interval);
  });
}

async function doPull() {
  const st = loadState();
  const outRoot = artifactRoot(ARTIFACT_DIR, planId);
  const res = await pullArtifacts({
    gw,
    planId,
    tasks: planTasks,
    state: st,
    outRoot,
    log: (kind, text) => {
      const color = kind === 'pulled' ? C.green : kind === 'reject' || kind === 'missing' ? C.red : C.dim;
      console.log(paint(kind.padEnd(7), color) + text);
    },
  });
  if (!res.pulled.length) {
    console.log(paint('no new artifacts for ' + planId, C.dim));
    if (res.missing.length) console.log(paint(res.missing.length + ' artifact(s) missing on the node', C.yellow));
    return;
  }
  console.log('');
  console.log(paint('total ' + res.pulled.length + ' file(s), ' + res.bytes + ' bytes -> ' + outRoot, C.bold));
}

function doArtifacts() {
  const root = artifactRoot(ARTIFACT_DIR, planId);
  const files = listPulled(root);
  if (!files.length) {
    console.log(paint('nothing pulled yet for ' + planId, C.dim));
    return;
  }
  console.log(paint('artifacts for ' + planId + ' (' + root + ')', C.bold));
  for (const f of files) {
    console.log(f.path.padEnd(56) + String(f.size).padStart(9) + ' B');
  }
}

async function doDebug() {
  const st = loadState();
  const events = [];
  const push = (ts, src, id, what, detail) => {
    if (ts) events.push({ ts, src, id, what, detail });
  };
  // 节点台账保留同一 task_id 的历史尝试；只取本次运行的窗口，否则 debug 会把
  // 上一轮 selfcheck 的事件一起合并进来（出现 +12m41s 这种离谱偏移）。
  const runStamps = planTasks.flatMap((t) => {
    const s = st.tasks[t.id] || {};
    return [s.started_at, s.finished_at].filter(Boolean);
  });
  const winFrom = runStamps.length ? Math.min(...runStamps) - 2000 : 0;
  const winTo = runStamps.length ? Math.max(...runStamps) + 5000 : Number.MAX_SAFE_INTEGER;

  for (const t of planTasks) {
    const s = st.tasks[t.id] || {};
    if (s.started_at) push(s.started_at, 'local', t.id, 'start', 'attempt ' + s.attempts + ' on ' + (s.executor || '?'));
    if (s.finished_at) push(s.finished_at, 'local', t.id, s.status, (s.validation || s.error || '').slice(0, 80));
    if (!s.gateway_task_id) continue;
    let logs;
    try {
      logs = await gw.getLogs(s.gateway_task_id, 500);
    } catch {
      logs = { events: [] };
    }
    for (const ev of logs.events || []) {
      const ts = ev.ts * 1000;
      if (ts < winFrom || ts > winTo) continue;
      push(ts, 'mac', t.id, ev.type, JSON.stringify(ev.payload === undefined ? '' : ev.payload).slice(0, 90));
    }
  }
  events.sort((a, b) => a.ts - b.ts);

  // 墙钟/并行度/失败/耗时的口径只有一份（core/plan.mjs 的 runStats），
  // 否则 CLI 和 Web 控制台会对同一次运行给出两个「并行度」。
  const rs = runStats(planTasks, st);
  const failures = rs.failures;
  const cancelled = rs.cancelled;
  const orphaned = rs.orphaned || [];
  const durations = rs.durations;
  const sumDurations = rs.sum_ms;
  const wall = rs.wall_ms;
  const speedup = rs.speedup;

  if (asJson) {
    console.log(JSON.stringify({
      plan_id: planId,
      wall_ms: wall,
      speedup,
      failures: failures.map((f) => ({ id: f.id, error: f.s.error })),
      cancelled: cancelled.map((c) => c.id),
      events,
    }, null, 2));
    return;
  }

  const t0 = events.length ? events[0].ts : Date.now();
  console.log(paint('timeline  ' + planId + '  (' + events.length + ' events)', C.bold));
  for (const ev of events) {
    const rel = '+' + fmtMs(ev.ts - t0).padStart(7);
    const color = ev.what.includes('failed') ? C.red
      : ev.what.startsWith('task.completed') ? C.green
        : ev.what.includes('cancel') ? C.yellow : C.dim;
    console.log('  ' + paint(rel, C.dim) + ' ' + paint(ev.src.padEnd(5), C.dim) +
      ' ' + ev.id.padEnd(20) + ' ' + paint(ev.what.padEnd(16), color) + ' ' + paint(ev.detail, C.dim));
  }

  console.log('');
  console.log(paint('diagnosis', C.bold));
  console.log('  wall time        ' + fmtMs(wall));
  console.log('  sum of task time ' + fmtMs(sumDurations));
  const retriedAny = planTasks.some((t) => ((st.tasks[t.id] || {}).attempts || 0) > 1);
  let note = '';
  if (speedup < 1.15 && planTasks.length > 1) {
    // 重试退避会让执行段串起来，这是设计行为，不是并发 bug。
    note = retriedAny
      ? '  (serialized by retry backoff, not a concurrency bug)'
      : '  ' + paint('(serialized - check max_concurrency or dependencies)', C.yellow);
  }
  console.log('  parallelism      ' + speedup.toFixed(2) + 'x' + note);
  if (durations.length) {
    const slow = [...durations].sort((a, b) => b.ms - a.ms).slice(0, 3);
    console.log('  slowest          ' + slow.map((x) => x.id + ' ' + fmtMs(x.ms)).join(', '));
  }
  if (!failures.length) {
    console.log('  failures         ' + paint('none', C.green));
  } else {
    for (const f of failures) {
      console.log('  failed           ' + paint(f.id, C.red) + '  ' + String(f.s.error || '').slice(0, 200));
      const deps = (planTasks.find((t) => t.id === f.id) || {}).depends_on || [];
      if (deps.length) {
        const bad = deps.filter((d) => ['failed', 'cancelled'].includes((st.tasks[d] || {}).status));
        if (bad.length) console.log('                   upstream ' + bad.join(',') + ' also bad');
      }
    }
    if (cancelled.length) {
      console.log('  cascaded         ' + cancelled.map((c) => c.id).join(', ') +
        paint('  (blocked by the failure above, not independent)', C.dim));
    }
    const retries = planTasks.filter((t) => ((st.tasks[t.id] || {}).attempts || 0) > 1)
      .map((t) => t.id + ' x' + st.tasks[t.id].attempts);
    if (retries.length) {
      console.log('  retried          ' + retries.join(', ') + paint('  (backoff min(Dmax, D0*2^n)+jitter)', C.dim));
    }
  }
  // 隔离任务单独列一段：worktree 不自动合并，改动只在分支上。
  // 不列出来，人就会以为任务产物只是 artifacts 里那几个文件。
  const isolated = planTasks.filter((t) => (st.tasks[t.id] || {}).worktree);
  if (isolated.length) {
    console.log('');
    console.log(paint('worktrees (isolated, not merged)', C.bold));
    for (const t of isolated) {
      const wt = st.tasks[t.id].worktree;
      console.log('  ' + t.id.padEnd(20) + ' ' + (wt.branch || '?') +
        paint('  ' + String(wt.path || ''), C.dim));
    }
    console.log(paint('  merge is a human decision: git -C <repo> merge --no-ff dsh/<task>', C.dim));
  }

  console.log('');
  console.log(paint('next: node observe.mjs pull ' + path.basename(planPath) + '   # collect artifacts', C.dim));
}

const run = { progress: doProgress, pull: doPull, artifacts: doArtifacts, debug: doDebug }[cmd];
if (!run) {
  console.error('unknown command: ' + cmd);
  process.exit(2);
}
await run();
// 让事件循环自然 drain：Windows 上 process.exit() 会和 fetch agent 抢关闭，
// 触发 libuv 的 UV_HANDLE_CLOSING 断言。
process.exitCode = 0;
