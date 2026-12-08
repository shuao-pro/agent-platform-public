#!/usr/bin/env node
/**
 * 校验 orchestrator/plans/ 下每个计划都能通过协议层 strict 校验。
 *
 *   node orchestrator/validate-plans.mjs            # 校验全部
 *   node orchestrator/validate-plans.mjs --verbose  # 顺带打印 id/任务数/路由
 *
 * CI 里跑这一条，就能挡住「PR 塞进一个协议不认的计划」——
 * 否则要到 orchestrator 真去跑的时候才会 exit 2。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlan, describePlanErrors, routeTask } from '../core/plan.mjs';
import { parse as parseProto, PROTOCOL_VERSION } from '../protocol/semantic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'plans');
const verbose = process.argv.includes('--verbose');

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
// plans/invalid/ 下是负样本：它们必须被拒绝。正向计划全过 + 负样本全拒，
// 才算「校验器真的在校验」——只跑正向的话，一个永远返回 ok 的校验器也能骗过 CI。
const INVALID_DIR = path.join(DIR, 'invalid');
let bad = 0;

for (const f of files) {
  const file = path.join(DIR, f);
  // 与编排器、控制台、ap 同一个装载实现：读 → 协议 strict → 图 → id。
  // 这里如果自己拼一遍，CI 通过的计划仍可能在开跑时被拒（顺序一错就复现）。
  const r = loadPlan(file, { parse: parseProto });
  if (!r.ok) {
    const detail = describePlanErrors(r.errors);
    console.log('FAIL  ' + f.padEnd(26) + (r.stage === 'graph' ? 'graph: ' : '') + detail.slice(0, 120));
    bad++;
    continue;
  }
  const routes = verbose ? '  ' + r.tasks.map((t) => t.id + ':' + routeTask(t).runtime).join(' ') : '';
  console.log((r.warnings.length ? 'WARN  ' : 'ok    ') + f.padEnd(26) + 'id=' + r.id.padEnd(22) + 'tasks=' + String(r.tasks.length).padEnd(3) + routes);
  if (r.warnings.length) for (const w of r.warnings) console.log('        warning: ' + w);
}

const negatives = fs.existsSync(INVALID_DIR)
  ? fs.readdirSync(INVALID_DIR).filter((f) => f.endsWith('.json')).sort()
  : [];
let notRejected = 0;
for (const f of negatives) {
  const r = loadPlan(path.join(INVALID_DIR, f), { parse: parseProto });
  const rejected = !r.ok;
  const why = rejected ? (r.stage === 'read' ? describePlanErrors(r.errors).slice(0, 80) : r.stage) : '';
  if (!rejected) notRejected++;
  console.log((rejected ? 'ok    ' : 'FAIL  ') + ('invalid/' + f).padEnd(26) + (rejected ? 'rejected (' + why + ')' : 'was ACCEPTED but must be rejected'));
}

console.log('');
const ok = bad === 0 && notRejected === 0;
if (bad === 0) console.log('plans: ' + files.length + '/' + files.length + ' valid against protocol ' + PROTOCOL_VERSION);
else console.log('plans: ' + bad + ' of ' + files.length + ' rejected');
console.log('negative fixtures: ' + (negatives.length - notRejected) + '/' + negatives.length + ' correctly rejected');
process.exitCode = ok ? 0 : 1;
