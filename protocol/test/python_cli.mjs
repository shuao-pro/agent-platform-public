#!/usr/bin/env node
/**
 * Python 侧协议入口（protocol/cli.py）的回归：它必须和 Node 侧对同一份数据给出同一个结论。
 *
 * 这个测试存在的理由，就是「两套实现会漂移」这件事本身——
 * 只测 Python 自己能跑起来没有意义，要测的是**它和别人一致**。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE)); // protocol/test → 仓库根
const CLI = path.join(REPO, 'protocol', 'cli.py');

// CI 的 parity 步骤本来就要求 python3；这里沿用同一套发现顺序。
function findPython() {
  for (const exe of [process.env.PY, 'python3', 'python']) {
    if (!exe) continue;
    try {
      execFileSync(exe, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
      });
      return exe;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

const PY = findPython();
if (!PY) {
  console.log('python cli: SKIP（找不到 >=3.9 的 python3；CI 上由 parity 步骤保证存在）');
  process.exit(0);
}

function cli(args, env = null) {
  try {
    const stdout = execFileSync(PY, [CLI, ...args], {
      cwd: REPO, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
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
function ok(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + String((err && err.message) || err).split('\n')[0]);
    process.exitCode = 1;
  }
}

const plansDir = path.join(REPO, 'orchestrator', 'plans');
const plans = fs.readdirSync(plansDir).filter((f) => f.endsWith('.json')).sort();

ok('version --json 声明协议版本与 kinds', () => {
  const r = cli(['version', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.match(j.protocol, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(j.kinds, ['plan', 'task', 'execution', 'event', 'result']);
});

ok('仓库里每个计划都能通过 Python 侧的 L2 校验', () => {
  assert.ok(plans.length > 0);
  for (const f of plans) {
    const r = cli(['check', path.join('orchestrator', 'plans', f)]);
    assert.equal(r.code, 0, f + ' 被拒: ' + (r.stdout + r.stderr).trim().split('\n').slice(0, 4).join(' | '));
  }
});

ok('计划文件用的是协议字段 task_id（不是内部 id）', () => {
  // 这条钉住的是「数据符合契约」：以前 13 个计划都写 id，靠 core/plan.mjs 的 readPlan
  // 静默改名才对得上 schema——任何不经 readPlan 的消费者（Python、外部工具、文档）都会看到全盘非法。
  for (const f of plans) {
    const doc = JSON.parse(fs.readFileSync(path.join(plansDir, f), 'utf8'));
    for (const t of doc.tasks || []) {
      assert.ok(t.task_id, f + ': 任务缺少 task_id');
      assert.equal(t.id, undefined, f + ': 任务残留内部字段 id');
    }
  }
});

ok('结构不合法的任务被拒，且错误指向缺失字段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pycli-'));
  const bad = path.join(dir, 'broken.json');
  // 缺 prompt —— schema required 里必须有它
  fs.writeFileSync(bad, JSON.stringify({ plan_id: 'broken', tasks: [{ task_id: 'a' }] }));
  const r = cli(['check', bad]);
  assert.equal(r.code, 1, '应当以 1 退出');
  assert.match(r.stdout, /prompt/);
  fs.rmSync(dir, { recursive: true, force: true });
});

ok('未知字段在 strict 下被拒、在 --loose 下只是警告', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pycli-'));
  const file = path.join(dir, 'extra.json');
  fs.writeFileSync(file, JSON.stringify({ plan_id: 'x', name: '不该存在', tasks: [{ task_id: 'a', prompt: 'echo hi' }] }));
  const strict = cli(['check', file]);
  const loose = cli(['check', file, '--loose']);
  assert.equal(strict.code, 1);
  assert.match(strict.stdout, /unknown field/);
  assert.equal(loose.code, 0, 'loose 是入站语义，未知字段只记警告');
  assert.match(loose.stdout, /warning/);
  fs.rmSync(dir, { recursive: true, force: true });
});

ok('环由控制面判：Python 只报结构通过并明说拓扑未判', () => {
  // 分工写死在输出里，免得有人以为「Python 说 ok 就等于计划能跑」。
  const r = cli(['check', path.join('orchestrator', 'plans', 'invalid', 'cycle-detect.json')]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /拓扑未判/);
});

ok('错误分类与 Node 侧一致', () => {
  const sample = 'gateway 502 bad gateway';
  const py = cli(['classify', sample, '--json']);
  assert.equal(py.code, 0, py.stderr);
  const fromPy = JSON.parse(py.stdout);
  // 用 Node 自己的实现算同一个输入，两边必须给同一个答案
  const script = 'import("./protocol/semantic.mjs").then(m => console.log(JSON.stringify(m.classifyError(process.argv[1]))))';
  const fromNode = JSON.parse(execFileSync(process.execPath, ['-e', script, sample], {
    cwd: REPO, encoding: 'utf8', timeout: 30000,
  }));
  assert.deepEqual(fromPy, fromNode);
  assert.equal(fromPy.error_class, 'network');
  assert.equal(fromPy.retryable, true);
});

ok('终态不可离开，与状态机一致', () => {
  assert.equal(cli(['transition', 'running', 'verifying']).code, 0);
  const back = cli(['transition', 'completed', 'running']);
  assert.equal(back.code, 1);
  assert.match(back.stdout, /terminal/);
});

ok('未知动作退出码 2', () => {
  const r = cli(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /未知动作/);
});

// ── 语言：--lang en 一个汉字都不许有，默认必须还是中文 ──────────────
// 口径与 JS 侧 core/i18n.mjs 一致：--lang > AP_LANG > LC_ALL/LC_MESSAGES/LANG > zh。
const CJK = /[\u3400-\u9fff\u3000-\u303f\uff01-\uff60]/;
const NO_ZH_ENV = { AP_LANG: '', LC_ALL: '', LC_MESSAGES: '', LANG: '' };
const demoPlan = path.join('orchestrator', 'plans', 'demo-pipeline.json');

ok('--lang en help 全英文，无汉字', () => {
  const out = cli(['--lang', 'en', 'help']).stdout;
  const bad = out.split('\n').filter((l) => CJK.test(l));
  assert.deepEqual(bad, [], '中文残留： ' + bad.join(' | '));
});

ok('--lang en check 合法计划 全英文，无汉字', () => {
  const r = cli(['--lang', 'en', 'check', demoPlan]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const bad = (r.stdout + r.stderr).split('\n').filter((l) => CJK.test(l));
  assert.deepEqual(bad, [], '中文残留： ' + bad.join(' | '));
});

ok('默认输出仍是中文（别把中文删成英文）', () => {
  const r = cli(['check', demoPlan], NO_ZH_ENV);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(CJK.test(r.stdout), '默认应输出中文：' + r.stdout.slice(0, 120));
});

console.log('');
console.log('python cli: ' + passed + ' assertions hold' + (process.exitCode ? '，有失败' : ''));
