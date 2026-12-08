#!/usr/bin/env node
/**
 * Worktree 隔离的端到端回归：两个任务写同一个文件名，必须互不覆盖。
 *
 *   node orchestrator/test/worktree-e2e.mjs
 *
 * 单测（core/test/worktree.mjs）钉的是 createWorktree 自己的语义；这里钉的是它
 * 被接进编排循环之后的结果：任务真的在各自的树里跑、主工作区一个字节都没被动、
 * 台账记下了分支、而且失败不会静默回落到共享工作区。
 *
 * 只依赖 git 和 node，不需要 Mac、不需要网络，CI 能跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(HERE));
const node = process.execPath;
let pass = 0;

function ok(name, fn) {
  try {
    fn();
    pass++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + (err && err.message));
    throw err;
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wt-e2e-'));
const repo = path.join(dir, 'repo');
fs.mkdirSync(repo);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

git('init', '-q', '-b', 'main');
git('config', 'user.email', 'e2e@example.invalid');
git('config', 'user.name', 'e2e');
fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
git('add', 'base.txt');
git('commit', '-q', '-m', 'base');

// 同一段脚本换个字母：谁先落盘谁赢，正是隔离要防的那件事。
const writer = (letter) =>
  'node -e "require(\'fs\').writeFileSync(\'shared.txt\',\'' + letter +
  '\');process.stdout.write(require(\'fs\').readFileSync(\'shared.txt\',\'utf8\'))"';

const planPath = path.join(dir, 'plan.json');
fs.writeFileSync(
  planPath,
  JSON.stringify({
    plan_id: 'worktree-e2e',
    max_concurrency: 3,
    max_runtime_s: 120,
    tasks: [
      { id: 'a', runtime: 'local_shell', cwd: repo, isolate: true, prompt: writer('A'), expect: 'A', timeout_s: 60 },
      { id: 'b', runtime: 'local_shell', cwd: repo, isolate: true, prompt: writer('B'), expect: 'B', timeout_s: 60 },
      {
        id: 'peek',
        runtime: 'local_shell',
        cwd: repo,
        depends_on: ['a', 'b'],
        // 主工作区（不是任何 worktree）里不该出现 shared.txt —— 出现就说明有任务
        // 落在了共享目录上，隔离是假的。
        prompt: 'node -e "const fs=require(\'fs\');process.stdout.write(fs.existsSync(\'shared.txt\')?\'LEAKED\':\'CLEAN\')"',
        expect: 'CLEAN',
        timeout_s: 60,
      },
    ],
  }),
);

const child = spawn(node, [path.join(HERE, '..', 'orchestrator.mjs'), 'run', planPath], {
  cwd: ROOT,
  env: Object.assign({}, process.env, {
    ORCHESTRATOR_EVENTS: 'off',
    ORCHESTRATOR_POLL_MS: '120',
    DSH_AGENT_HOME: path.join(dir, 'runtime'),
    // 工作树放临时目录，别往仓库的 runtime/ 里堆。
    DSH_WORKTREE_HOME: path.join(dir, 'wt'),
  }),
  stdio: ['ignore', 'pipe', 'pipe'],
});

let out = '';
child.stdout.on('data', (c) => (out += c));
child.stderr.on('data', (c) => (out += c));

const code = await new Promise((r) => child.on('exit', r));

const ledgerPath = path.join(dir, 'runtime', 'state', 'worktree-e2e.json');
const ledger = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : null;
if (process.env.DEBUG_OUT) console.log('--- child output ---\n' + out);

try {
  ok('三个任务全部完成（隔离不该改变任务本身能否跑通）', () => {
    assert.ok(ledger, '台账不存在: ' + ledgerPath);
    for (const id of ['a', 'b', 'peek']) {
      assert.equal(ledger.tasks[id].status, 'completed', id + ' 实际 ' + ledger.tasks[id].status + '\n' + out);
    }
  });

  ok('两个任务各自写了 shared.txt，内容没有被对方覆盖', () => {
    const a = ledger.tasks.a.worktree;
    const b = ledger.tasks.b.worktree;
    assert.ok(a && b, '台账里没记 worktree');
    assert.notEqual(a.path, b.path, '两个任务拿到了同一个工作树');
    assert.equal(fs.readFileSync(path.join(a.path, 'shared.txt'), 'utf8'), 'A');
    assert.equal(fs.readFileSync(path.join(b.path, 'shared.txt'), 'utf8'), 'B');
  });

  ok('分支按任务命名且互不相同', () => {
    assert.equal(ledger.tasks.a.worktree.branch, 'dsh/a');
    assert.equal(ledger.tasks.b.worktree.branch, 'dsh/b');
  });

  ok('主工作区没被污染：shared.txt 不在仓库里，git status 干净', () => {
    assert.equal(fs.existsSync(path.join(repo, 'shared.txt')), false, 'shared.txt 漏进了主工作区');
    assert.equal(git('status', '--porcelain').trim(), '', '主工作区有未提交改动');
  });

  ok('没有 isolate 的任务照旧跑在主工作区（不强迫所有任务建树）', () => {
    assert.equal(ledger.tasks.peek.worktree, undefined);
    assert.match(String(ledger.tasks.peek.validation || ''), /CLEAN/);
  });

  ok('日志说清了每个任务建在哪，而不是只留一句 completed', () => {
    assert.match(out, /worktree-created a -> dsh\/a /);
    assert.match(out, /worktree-created b -> dsh\/b /);
  });

  ok('隔离任务的改动留在分支上（提交后才能被 merge，说明确实没自动合并）', () => {
    const branches = git('branch', '--list', 'dsh/*', '--format=%(refname:short)').trim().split(/\r?\n/).sort();
    assert.deepEqual(branches, ['dsh/a', 'dsh/b']);
    // 改动未提交 → 分支上没有 shared.txt；这是「不自动合并」的直接证据。
    const onBranch = git('ls-tree', '--name-only', 'dsh/a').trim().split(/\r?\n/);
    assert.equal(onBranch.includes('shared.txt'), false);
  });

  console.log('');
  console.log('worktree-e2e: ' + pass + ' assertions hold');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
