#!/usr/bin/env node
/**
 * ap（统一入口）自己的测试：只验「这一层」——动作表、计划名解析、退出码、--json 形状。
 * 它不重测被委托的命令（那些各有各的测试），否则失败信息会指向错误的地方。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const AP = path.join(REPO, 'bin', 'ap.mjs');

function ap(args, opts) {
  const o = opts || {};
  try {
    const stdout = execFileSync(process.execPath, [AP, ...args], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, o.env || {}),
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : -1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + String((err && err.message) || err).split('\n')[0]);
    process.exitCode = 1;
  }
}

const plansDir = path.join(REPO, 'orchestrator', 'plans');
const planFiles = fs.readdirSync(plansDir).filter((f) => f.endsWith('.json'));
const firstName = planFiles.map((f) => f.slice(0, -5)).sort()[0];

await ok('不带参数 = 帮助，退出码 0', async () => {
  const r = ap([]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /平台唯一入口/);
  assert.match(r.stdout, /ap run <计划>/);
});

await ok('--help 与 help 等价', async () => {
  const a = ap(['--help']);
  const b = ap(['help']);
  assert.equal(a.code, 0);
  assert.equal(a.stdout, b.stdout);
});

await ok('help <动作> 只讲一个动作', async () => {
  const r = ap(['help', 'run']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /ap run <计划>/);
  assert.doesNotMatch(r.stdout, /ap doctor/);
});

await ok('version --json 字段齐全', async () => {
  const r = ap(['version', '--json']);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(j.ap, pkg.version);
  assert.equal(j.protocol, '1.0.0');
  assert.equal(j.node, process.versions.node);
  assert.equal(j.repo, REPO);
});

await ok('plans --json 覆盖 plans/ 下全部计划且都合法', async () => {
  const r = ap(['plans', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  assert.equal(rows.length, planFiles.length);
  for (const row of rows) assert.equal(row.status, 'ok', row.name + ': ' + row.error);
  assert.ok(rows.every((x) => x.tasks > 0));
});

await ok('plans 文本表格里有每个计划名', async () => {
  const r = ap(['plans']);
  assert.equal(r.code, 0);
  for (const f of planFiles) assert.ok(r.stdout.includes(f.slice(0, -5)), '缺少 ' + f);
  assert.match(r.stdout, /全部通过协议校验/);
});

await ok('计划名可以不带路径也不带 .json', async () => {
  const bare = ap(['validate', firstName]);
  const full = ap(['validate', path.join(plansDir, firstName + '.json')]);
  assert.equal(bare.code, 0, bare.stderr);
  assert.equal(full.code, 0, full.stderr);
  assert.ok(bare.stdout.includes(firstName + '.json'), bare.stdout);
});

await ok('validate 不带参数 = 校验全部 + 负样本', async () => {
  const r = ap(['validate']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /correctly rejected/);
});

await ok('未知动作退出码 2 并列出可用动作', async () => {
  const r = ap(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /未知动作/);
  assert.match(r.stderr, /可用: run/);
});

await ok('计划名不存在退出码 2，且提示可用计划', async () => {
  const r = ap(['run', 'no-such-plan']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /找不到计划/);
  assert.ok(r.stderr.includes(firstName), r.stderr);
});

await ok('deploy 缺子命令退出码 2', async () => {
  const r = ap(['deploy']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /ap deploy check/);
});

await ok('node 不带子命令时打印子命令表而不是报错', async () => {
  const r = ap(['node']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /health submit wait/);
});

// ap nodes --json 曾经静默打印人读版：parseArgs 把开关存成键 'json'，
// 而代码里写的是 args.flags.has('--json')，永远为假。脚本拿它当机器可读出口，
// 假绿比报错更难发现，所以在这里钉死「必须能 JSON.parse」。
await ok('nodes --json 输出可解析的 JSON（不是人读版）', async () => {
  const r = ap(['nodes', '--json'], { env: { DSH_NODES_FILE: path.join(REPO, 'no-such-nodes.json') } });
  assert.equal(r.code, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(typeof doc.url, 'string');
  assert.equal(doc.exists, false);
  assert.ok(Array.isArray(doc.allow));
  assert.ok(!/清单 /.test(r.stdout), '不该混进人读表头');
});

await ok('nodes 文本版说清「清单不存在」与「令牌从哪来」', async () => {
  const r = ap(['nodes'], { env: { DSH_NODES_FILE: path.join(REPO, 'no-such-nodes.json') } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /不存在/);
  assert.match(r.stdout, /127\.0\.0\.1:8800/);
});

await ok('test 过滤不到用例时退出码 2，不会真去跑测试', async () => {
  const r = ap(['test', 'no-such-suite']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /没有匹配/);
});

// 台账守卫：对一个已经跑完的计划再 run，不能「0.4s SUCCEEDED」地蒙混过去。
// 用临时 --state 目录造台账，不碰真实 runtime/state。
// CI 的干净检出里没有 runtime/（它是 gitignore 的产物目录），先建出来再 mkdtemp，
// 否则这条用例会在 CI 上 ENOENT，而本机因为 logger 早把 runtime/ 建好了永远看不出来。
const guardRoot = path.join(REPO, 'runtime');
fs.mkdirSync(guardRoot, { recursive: true });
const guardDir = fs.mkdtempSync(path.join(guardRoot, '.cli-guard-'));

await ok('run 遇到未结束的台账会拒绝，并指向 resume', async () => {
  fs.writeFileSync(
    path.join(guardDir, 'demo-pipeline.json'),
    JSON.stringify({ plan_id: 'demo-pipeline', created_at: 1, tasks: { prepare: { status: 'running' } } }),
  );
  const r = ap(['run', 'demo-pipeline', '--state', guardDir]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /没结束的任务/);
  assert.match(r.stderr, /ap resume demo-pipeline/);
  // 拒绝就真的没动手：台账原封不动
  const led = JSON.parse(fs.readFileSync(path.join(guardDir, 'demo-pipeline.json'), 'utf8'));
  assert.equal(led.tasks.prepare.status, 'running');
});

// 这个用例要真的把编排器跑起来（存档发生在派发之前，只能靠真跑验证），
// 所以计划必须是**全本地**的：写一份只含一个 local_shell 任务的临时计划，
// 而不是复用 plans/ 里的 demo-pipeline —— 它的任务全是 shell，要连执行节点。
// 以前这条用例在本机很快（节点就在旁边），换成没有节点的机器就会一路重试到
// max_runtime_s（600s），测试挂死而输出全是 ok：和环境强耦合的假绿。
const guardPlan = path.join(guardDir, 'guard-plan.json');
fs.writeFileSync(guardPlan, JSON.stringify({
  plan_id: 'demo-pipeline',
  max_concurrency: 1,
  max_runtime_s: 60,
  tasks: [{ task_id: 'prepare', runtime: 'local_shell', prompt: 'echo GUARD_OK', expect: 'GUARD_OK', timeout_s: 20 }],
}));

await ok('run --reset 把旧台账存档而不是删掉', async () => {
  // 不校验编排器的结局（那是 selfcheck 的事），只校验「存档」这一层：
  // 上一轮状态必须留在 .prev.json 里。
  const r = ap(['run', guardPlan, '--state', guardDir, '--reset']);
  assert.match(r.stdout, /台账已存档为 demo-pipeline\.prev\.json/);
  const prev = JSON.parse(fs.readFileSync(path.join(guardDir, 'demo-pipeline.prev.json'), 'utf8'));
  assert.equal(prev.tasks.prepare.status, 'running', '存档里应保留上一轮状态');
});

fs.rmSync(guardDir, { recursive: true, force: true });

await ok('帮助与版本输出不夹带宿主报错', async () => {
  const r = ap(['version']);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stdout + r.stderr, /os_crypt/);
});

console.log('');
if (process.exitCode) console.log('cli: ' + passed + ' assertions hold, 有失败');
else console.log('cli: ' + passed + ' assertions hold');
