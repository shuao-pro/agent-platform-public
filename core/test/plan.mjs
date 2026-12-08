#!/usr/bin/env node
/**
 * 计划装载与终端表格的单测。
 *
 * 这两件事各只需要一个实现，而「只有一个实现」本身是可以被写错的：
 *   - 装载的**顺序**是契约：协议 strict 先于补内部 id（schema 是 additionalProperties:false，
 *     先塞 id 就会被如实报 unknown field），图校验必须在 schema 之后（环与悬空依赖 schema 管不到）。
 *   - 列宽算错不会报错，只会让同一张表在两处差一列。
 * 边界规则（R28/R29）挡的是「又写了一份」，这里挡的是「唯一那份写错了」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlan, checkPlanDoc, describePlanErrors } from '../../core/plan.mjs';
import { dw, pad } from '../../core/text.mjs';
import { parse as parseProto } from '../../protocol/semantic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const PLANS = path.join(REPO, 'orchestrator', 'plans');

let pass = 0;
const fails = [];
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fails.push(name + (extra ? ' — ' + extra : ''));
    console.log('FAIL ' + name + (extra ? ' — ' + extra : ''));
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plan-test-'));
const write = (name, doc) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return file;
};
const plan = (tasks, extra) => ({ plan_id: 'unit', max_concurrency: 2, ...extra, tasks });
const task = (id, more) => ({ task_id: id, prompt: 'noop ' + id, runtime: 'local_shell', timeout_s: 30, ...more });

try {
  // ── 装载：四个出口 ────────────────────────────────────────────────────
  const good = write('good.json', plan([task('a'), task('b', { depends_on: ['a'] })]));
  const t1 = loadPlan(good, { parse: parseProto });
  ok(t1.ok && t1.stage === 'ok', '合法计划：ok', JSON.stringify(t1.errors));
  ok(t1.id === 'unit', 'id 取自计划内容（plan_id），不是文件名', t1.id);
  ok(t1.tasks.length === 2 && t1.tasks.every((t) => t.id === t.task_id), '任务带上内部 id（= task_id）');

  const t2 = loadPlan(path.join(tmp, 'nope.json'), { parse: parseProto });
  ok(!t2.ok && t2.stage === 'read' && t2.errors.length === 1, '文件读不到：stage=read，不抛异常', t2.stage);

  // 严格 schema：多一个字段就必须被拒（这正是「先补 id 再校验」会踩的坑）。
  const extraField = write('extra.json', plan([{ ...task('a'), bogus_field: 1 }]));
  const t3 = loadPlan(extraField, { parse: parseProto });
  ok(!t3.ok && t3.stage === 'schema', '协议 strict：未知字段被拒', t3.stage);
  ok(/bogus_field/.test(describePlanErrors(t3.errors)), '错误里说清是哪个字段', describePlanErrors(t3.errors).slice(0, 80));

  const cyclic = write('cycle.json', plan([task('a', { depends_on: ['b'] }), task('b', { depends_on: ['a'] })]));
  const t4 = loadPlan(cyclic, { parse: parseProto });
  ok(!t4.ok && t4.stage === 'graph' && /cycle/.test(t4.errors[0].message), '环：stage=graph（schema 管不到）', t4.stage + ' ' + describePlanErrors(t4.errors).slice(0, 60));

  // 顺序反了会怎样：先补 id 再 strict 校验 —— 必须被拒，这条断言解释 R28 为什么要存在。
  const docWithIds = JSON.parse(JSON.stringify(fs.existsSync(good) ? JSON.parse(fs.readFileSync(good, 'utf8')) : {}));
  for (const t of docWithIds.tasks) t.id = t.task_id;
  const strictFirst = parseProto('plan', docWithIds, { strict: true });
  ok(!strictFirst.ok && strictFirst.errors.some((e) => /unknown field/i.test(e.message)),
    '反证：先补内部 id 再 strict 校验必被拒（顺序是契约）', describePlanErrors(strictFirst.errors).slice(0, 60));

  // ── checkPlanDoc：手上已有对象时也走同一份判断（SDK 的 validate 用它）──
  const plain = JSON.parse(fs.readFileSync(good, 'utf8'));
  const c1 = checkPlanDoc(plain, { parse: parseProto });
  ok(c1.ok && c1.tasks.length === 2 && c1.plan !== plain, 'checkPlanDoc：合法对象通过，且不回写调用方的对象');
  ok(plain.tasks.every((t) => t.id === undefined), 'checkPlanDoc 不改入参（补 id 只发生在自己的副本上）');
  const c2 = checkPlanDoc(JSON.parse(fs.readFileSync(cyclic, 'utf8')), { parse: parseProto });
  ok(!c2.ok && c2.stage === 'graph', 'checkPlanDoc：环同样被拒');

  // 协议层不可用时降级成结构性检查，但必须说出 degraded，不许假装通过。
  const c3 = checkPlanDoc({ tasks: [task('a')] }, {});
  ok(c3.ok && c3.degraded === true, '没有协议层时降级，并标记 degraded');

  // 两种传法（裸函数 / {parse} 对象）必须判出同一个结论：
  // 传错形态不会报错，只会静默降级 —— 那样 R28 就成了一句空话。
  const asFn = loadPlan(extraField, { parse: parseProto });
  const asObj = loadPlan(extraField, { parse: { parse: parseProto } });
  ok(!asFn.ok && !asObj.ok && asFn.stage === asObj.stage,
    '裸 parse 函数与 {parse} 对象结论一致（不会静默降级）', asFn.stage + '/' + asObj.stage);
  ok(loadPlan(good, { parse: { parse: parseProto } }).ok, '同一份合法计划用 {parse} 传法也通过');

  // ── 终端宽度 ──────────────────────────────────────────────────────────
  ok(dw('abc') === 3 && dw('计划') === 4 && dw('a计b') === 4, 'dw：CJK 算两格，其余一格', dw('abc') + '/' + dw('计划') + '/' + dw('a计b'));
  ok(pad('计划', 8) === '计划    ' && dw(pad('计划', 8)) === 8, 'pad：按显示宽度补齐（不是按码点数）', JSON.stringify(pad('计划', 8)));
  ok(pad('abcdefgh', 4) === 'abcdefgh', 'pad：宽度不够时不截断', pad('abcdefgh', 4));

  console.log('');
  if (fails.length) {
    console.log('plan: ' + pass + ' assertions hold, ' + fails.length + ' failed');
    for (const f of fails) console.log('  FAIL ' + f);
    process.exitCode = 1;
  } else {
    console.log('plan: ' + pass + ' assertions hold');
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
