#!/usr/bin/env node
/**
 * 节点命令行工具 —— 一个入口覆盖手动排查与验收。
 *
 * 以前是 gwclient.mjs（手动调接口）和 gw-accept.mjs（接口验收）两个脚本，
 * 各自硬编码 URL/TOKEN；现在统一走 core/gateway-client.mjs，配置只从
 * GW_URL / GW_TOKEN 来。
 *
 *   node orchestrator/cli.mjs health
 *   node orchestrator/cli.mjs submit "<prompt>" [runtime] [timeout_s]
 *   node orchestrator/cli.mjs wait <task_id> [max_ms]
 *   node orchestrator/cli.mjs list [limit]
 *   node orchestrator/cli.mjs logs <task_id> [limit]
 *   node orchestrator/cli.mjs cancel <task_id>
 *   node orchestrator/cli.mjs artifacts <task_id>
 *   node orchestrator/cli.mjs artifact <task_id> <path>
 *   node orchestrator/cli.mjs accept
 *   node orchestrator/cli.mjs worktree <task_id> [--remove] [--keep-branch]
 */

import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { clientFromEnv } from '../core/gateway-client.mjs';

const gw = clientFromEnv();
const [cmd, ...rest] = process.argv.slice(2);

function pick(r) {
  console.log(JSON.stringify(r, null, 2));
}

async function health() {
  pick(await gw.health());
}

async function submit() {
  const prompt = rest[0];
  if (!prompt) {
    console.error('usage: cli.mjs submit "<prompt>" [runtime] [timeout_s]');
    process.exit(2);
  }
  const r = await gw.submitTask({
    prompt,
    runtime: rest[1] || 'dsh_next',
    timeout_s: Number(rest[2] || 600),
  });
  console.log('SUBMIT ' + JSON.stringify(r));
  if (r.task_id) console.log('TASK_ID=' + r.task_id);
}

async function wait() {
  const taskId = rest[0];
  const maxMs = Number(rest[1] || 300000);
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < maxMs) {
    const row = await gw.getTask(taskId);
    const st = row.status || '?';
    if (st !== last) {
      console.log('[' + ((Date.now() - t0) / 1000).toFixed(1) + 's] status=' + st);
      last = st;
    }
    if (['completed', 'failed', 'cancelled', 'orphaned'].includes(st)) {
      const res = await gw.getResult(taskId);
      console.log('RESULT status=' + res.status + ' duration_ms=' + res.duration_ms);
      console.log('TEXT: ' + String(res.text || '').slice(0, 600));
      if (res.error) console.log('ERROR: ' + String(res.error).slice(0, 400));
      return;
    }
    await delay(700);
  }
  console.log('TIMEOUT after ' + maxMs + 'ms');
}

async function list() {
  pick(await gw.listTasks(Number(rest[0] || 20)));
}

async function logs() {
  const r = await gw.getLogs(rest[0], Number(rest[1] || 40));
  console.log(JSON.stringify(r, null, 2).slice(0, 4000));
}

async function cancel() {
  pick(await gw.cancelTask(rest[0]));
}

async function artifacts() {
  pick(await gw.listArtifacts(rest[0]));
}

async function artifact() {
  const r = await gw.getArtifact(rest[0], rest[1]);
  const out = rest[2] || path.basename(rest[1]);
  fs.writeFileSync(out, Buffer.from(r.content || '', 'base64'));
  console.log('wrote ' + out + ' (' + (r.size || 0) + ' B, sha256 ' + String(r.sha256 || '').slice(0, 12) + ')');
}

/** 节点接口验收：九项，覆盖幂等、取消、事件流、并发。 */
async function accept() {
  const out = [];
  const pass = (n, ok, ev) => out.push({ n, ok, ev });

  const h = await gw.health();
  pass('health', h.ok === true, 'node=' + h.node_id + ' workers=' + h.workers);

  const rw = await gw.registerWorker('dsh_next');
  pass('register_worker', !!rw.worker_id, 'caps=' + (rw.capabilities || []).join(','));

  const s1 = await gw.submitTask({ prompt: 'sleep 2; echo C1', runtime: 'shell', timeout_s: 30 });
  const s2 = await gw.submitTask({ prompt: 'sleep 2; echo C2', runtime: 'shell', timeout_s: 30 });
  pass('submit_task', !!s1.task_id && !!s2.task_id, 'two task ids issued');

  const t0 = Date.now();
  const done = {};
  while (Date.now() - t0 < 60000 && Object.keys(done).length < 2) {
    for (const id of [s1.task_id, s2.task_id]) {
      if (done[id]) continue;
      const r = await gw.getTask(id);
      if (['completed', 'failed', 'cancelled', 'orphaned'].includes(r.status)) done[id] = r;
    }
    await delay(400);
  }
  const both = Object.values(done);
  pass('get_task', both.length === 2, 'statuses=' + both.map((x) => x.status).join(','));

  const r1 = await gw.getResult(s1.task_id);
  pass('get_result', String(r1.text || '').includes('C1'), 'text=' + JSON.stringify(String(r1.text || '').trim()));

  const lg = await gw.getLogs(s1.task_id, 50);
  pass('get_logs', (lg.events || []).length >= 2, 'events=' + (lg.events || []).length + ' types=' + (lg.events || []).map((e) => e.type).join('|'));

  const c = await gw.submitTask({ prompt: 'sleep 30; echo NOPE', runtime: 'shell', timeout_s: 60 });
  await delay(1200);
  const cc = await gw.cancelTask(c.task_id);
  pass('cancel_task', cc.status === 'cancelled', 'status=' + cc.status);

  const dup = await gw.submitTask({ task_id: s1.task_id, prompt: 'x', runtime: 'shell' });
  pass('idempotency', dup.deduplicated === true, 'same task_id not re-executed');

  const lt = await gw.listTasks(10);
  pass('list_tasks', (lt.tasks || []).length > 0, 'rows=' + (lt.tasks || []).length);

  for (const r of out) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.n.padEnd(16) + ' ' + r.ev);
  const ok = out.filter((x) => x.ok).length;
  console.log('\nTOTAL ' + ok + '/' + out.length);
  process.exitCode = ok === out.length ? 0 : 1;
}

/**
 * 看/收一次任务的隔离工作树。
 *
 * 不提供 merge：合并是人的决定（保留谁的改动、怎么解冲突），机器硬合要么冲突
 * 要么静默丢改动。这里只回答「它在哪、在哪个分支上」，收尾时给一条可以自己
 * 执行的 git 命令。
 */
async function worktree() {
  const taskId = rest[0];
  if (!taskId) {
    console.error('usage: cli.mjs worktree <task_id> [--remove] [--keep-branch]');
    process.exit(2);
  }
  const remove = rest.includes('--remove');
  const keepBranch = rest.includes('--keep-branch');
  const row = await gw.getTask(taskId);
  if (!row.worktree_path) {
    // 目录收掉之后分支可能还在（--keep-branch）：这时不该说「没有工作树」就完事，
    // 否则人不知道那份改动还在 dsh/<task> 上。
    if (row.worktree_branch) {
      console.log('worktree removed for ' + taskId + ' (status=' + row.status + ')');
      console.log('branch  ' + row.worktree_branch + '   # 改动仍在这条分支上');
      console.log('merge   git -C ' + (row.worktree_repo || '<repo>') + ' merge --no-ff ' + row.worktree_branch);
      return;
    }
    console.log('no worktree for ' + taskId + ' (status=' + row.status + ')');
    return;
  }
  console.log('task    ' + taskId + '  status=' + row.status);
  console.log('path    ' + row.worktree_path);
  console.log('branch  ' + row.worktree_branch);
  console.log('repo    ' + row.worktree_repo);
  console.log('merge   git -C ' + row.worktree_repo + ' merge --no-ff ' + row.worktree_branch + '   # 人或 agent 决定，本工具不做');
  if (!remove) return;
  const r = await gw.removeWorktree(taskId, { keepBranch });
  console.log('removed ' + r.path + '  branch_deleted=' + r.branch_deleted + (keepBranch ? '  (branch kept)' : ''));
}

const commands = { health, submit, wait, list, logs, cancel, artifacts, artifact, accept, worktree };
const run = commands[cmd];
if (!run) {
  console.error('usage: cli.mjs health|submit|wait|list|logs|cancel|artifacts|artifact|accept|worktree');
  process.exit(2);
}
try {
  await run();
} catch (err) {
  console.error('ERROR ' + String((err && err.message) || err));
  process.exitCode = 1;
}
process.exitCode = process.exitCode || 0;
