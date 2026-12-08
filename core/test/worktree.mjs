#!/usr/bin/env node
/**
 * Git Worktree 隔离的回归。
 *
 *   node core/test/worktree.mjs
 *
 * 守的是四件容易被"看起来能用"骗过的事：
 *   1. 幂等：同一个 task_id 第二次进来必须复用，不能新建（重试/重放会重复建）
 *   2. 隔离：worktree 里的写不落主工作区，两个任务的写互不可见
 *   3. 子目录：任务 cwd 是仓库子目录时，运行时目录也要落在 worktree 的对应子目录
 *   4. 不碰别人的东西：非本仓库登记的同名目录、非 dsh/ 前缀分支一律不删不列
 *
 * 全部在临时目录里建真仓库真提交，不 mock git —— 这层的坑（空仓库推断
 * --orphan、dirty 基准仓不继承改动）只有真跑才暴露。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createWorktree,
  listWorktrees,
  listOwn,
  removeWorktree,
  resolveRepo,
  safeName,
} from '../worktree.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wt-'));
const BASE = path.join(TMP, 'wthome');

function sh(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, 'git ' + args.join(' ') + ' 失败: ' + (r.stderr || ''));
  return r.stdout;
}

function mkrepo(name, { commit = true } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'test@example.com');
  sh(dir, 'config', 'user.name', 'test');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    sh(dir, 'add', 'a.txt');
    sh(dir, 'commit', '-q', '-m', 'init');
  }
  return dir;
}

let pass = 0;
function ok(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error('FAIL  ' + name);
    throw err;
  }
  pass++;
  console.log('ok    ' + name);
}

// 所有用例共用一套仓库；顺序有依赖，拆开反而要重复建仓。
const repo = mkrepo('repo');

ok('resolveRepo：根目录与子目录都能定位到同一个仓库', () => {
  const sub = path.join(repo, 'sub', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const atRoot = resolveRepo(repo);
  const atSub = resolveRepo(sub);
  assert.equal(atRoot.ok, true);
  assert.equal(path.resolve(atRoot.repo), path.resolve(repo));
  assert.equal(atRoot.prefix, '');
  // git 的 --show-prefix 一律正斜杠，跨平台不要拿 path.join 去比。
  assert.equal(atSub.prefix, 'sub/deep');
});

ok('resolveRepo：非仓库报 not_a_git_repo（而不是笼统的失败）', () => {
  const plain = path.join(TMP, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  const r = resolveRepo(plain);
  assert.equal(r.ok, false);
  assert.match(r.error, /^not_a_git_repo/);
});

ok('safeName：路径穿越被吃掉，不会跑出 base 目录', () => {
  assert.equal(safeName('../../etc/passwd'), 'etc-passwd');
  assert.equal(safeName('t1'), 't1');
  assert.throws(() => safeName(''));
});

ok('创建：目录、分支、登记项三样同时成立', () => {
  const wt = createWorktree({ cwd: repo, taskId: 't1', baseDir: BASE });
  assert.equal(wt.ok, true, wt.error);
  assert.equal(fs.existsSync(wt.path), true);
  assert.equal(fs.existsSync(path.join(wt.path, 'a.txt')), true);
  assert.equal(wt.branch, 'dsh/t1');
  assert.equal(wt.reused, false);
  assert.equal(wt.base_commit.length, 40);

  const listed = listWorktrees({ repo });
  assert.equal(listed.ok, true);
  const entry = listed.entries.find((e) => path.resolve(e.path) === path.resolve(wt.path));
  assert.ok(entry, 'worktree 必须出现在 git worktree list 里');
  assert.equal(entry.branch, 'dsh/t1');
});

ok('幂等：同一个 task_id 再进来复用同一目录，且不清理已有改动', () => {
  const first = createWorktree({ cwd: repo, taskId: 't1', baseDir: BASE });
  fs.writeFileSync(path.join(first.path, 'attempt1.txt'), 'from attempt 1\n');
  const again = createWorktree({ cwd: repo, taskId: 't1', baseDir: BASE });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.reused, true);
  assert.equal(path.resolve(again.path), path.resolve(first.path));
  assert.equal(
    fs.readFileSync(path.join(again.path, 'attempt1.txt'), 'utf8'),
    'from attempt 1\n',
    '重试要能看到上一轮写了什么',
  );
});

ok('隔离：worktree 的写不落主工作区', () => {
  const wt = createWorktree({ cwd: repo, taskId: 'iso', baseDir: BASE });
  fs.writeFileSync(path.join(wt.path, 'only-in-wt.txt'), 'x');
  assert.equal(fs.existsSync(path.join(repo, 'only-in-wt.txt')), false);
  const status = sh(repo, 'status', '--porcelain');
  assert.equal(status.trim(), '', '主工作区必须保持干净');
});

ok('隔离：两个任务各自写同名文件互不覆盖（这是共享工作区做不到的）', () => {
  const a = createWorktree({ cwd: repo, taskId: 'par-a', baseDir: BASE });
  const b = createWorktree({ cwd: repo, taskId: 'par-b', baseDir: BASE });
  assert.notEqual(path.resolve(a.path), path.resolve(b.path));
  fs.writeFileSync(path.join(a.path, 'same.txt'), 'A\n');
  fs.writeFileSync(path.join(b.path, 'same.txt'), 'B\n');
  assert.equal(fs.readFileSync(path.join(a.path, 'same.txt'), 'utf8'), 'A\n');
  assert.equal(fs.readFileSync(path.join(b.path, 'same.txt'), 'utf8'), 'B\n');
  assert.equal(fs.existsSync(path.join(repo, 'same.txt')), false);
});

ok('子目录：cwd 是仓库子目录时 workdir 落在 worktree 的对应子目录', () => {
  const wt = createWorktree({ cwd: path.join(repo, 'sub', 'deep'), taskId: 'sub1', baseDir: BASE });
  assert.equal(wt.ok, true, wt.error);
  assert.equal(wt.prefix, 'sub/deep');
  assert.equal(path.resolve(wt.workdir), path.join(path.resolve(wt.path), 'sub', 'deep'));
});

ok('dirty 基准仓：不继承未提交改动，但必须留痕', () => {
  fs.appendFileSync(path.join(repo, 'a.txt'), 'dirty-line\n');
  const wt = createWorktree({ cwd: repo, taskId: 'dirty1', baseDir: BASE });
  assert.equal(wt.ok, true, wt.error);
  assert.equal(wt.dirty, true);
  assert.ok(wt.dirty_count >= 1);
  // Windows 上 core.autocrlf 会把检出内容改成 CRLF，断言只比语义（有没有那条 dirty 行）。
  const seen = fs.readFileSync(path.join(wt.path, 'a.txt'), 'utf8');
  assert.equal(seen.includes('dirty-line'), false, 'worktree 从 HEAD 起步，不继承工作区的未提交改动');
  assert.equal(seen.trim(), 'one');
  sh(repo, 'checkout', '--', 'a.txt');
});

ok('不碰别人的：非 dsh/ 前缀的 worktree 不出现在 listOwn 里', () => {
  const own = path.join(TMP, 'user-wt');
  sh(repo, 'worktree', 'add', '-q', own, '-b', 'feature/mine');
  const all = listWorktrees({ repo });
  assert.ok(all.entries.some((e) => e.branch === 'feature/mine'));
  const mine = listOwn({ repo });
  assert.equal(mine.entries.every((e) => e.branch.startsWith('dsh/')), true);
  assert.equal(mine.entries.some((e) => e.branch === 'feature/mine'), false);
});

ok('不碰别人的：同名目录但不是登记项时拒绝创建，不删除目录', () => {
  const str = path.join(BASE, path.basename(repo) + '__ghost');
  fs.mkdirSync(str, { recursive: true });
  fs.writeFileSync(path.join(str, 'keep.txt'), 'user data\n');
  const r = createWorktree({ cwd: repo, taskId: 'ghost', baseDir: BASE });
  assert.equal(r.ok, false);
  assert.match(r.error, /worktree_path_exists_not_registered/);
  assert.equal(fs.existsSync(path.join(str, 'keep.txt')), true, '不认识的目录一个字节都不能动');
});

ok('删除：目录与分支一起清掉，登记项消失', () => {
  const wt = createWorktree({ cwd: repo, taskId: 'rm1', baseDir: BASE });
  assert.equal(fs.existsSync(wt.path), true);
  const r = removeWorktree({ repo, path: wt.path, branch: wt.branch });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.branchDeleted, true);
  assert.equal(fs.existsSync(wt.path), false);
  const listed = listWorktrees({ repo });
  assert.equal(listed.entries.some((e) => e.branch === 'dsh/rm1'), false);
});

ok('删除：keepBranch 时保留分支（合并前不能把唯一带改动的引用删掉）', () => {
  const wt = createWorktree({ cwd: repo, taskId: 'keep1', baseDir: BASE });
  fs.writeFileSync(path.join(wt.path, 'w.txt'), 'w\n');
  sh(wt.path, 'add', 'w.txt');
  sh(wt.path, 'commit', '-q', '-m', 'wt work');
  const r = removeWorktree({ repo, path: wt.path, branch: wt.branch, keepBranch: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.branchDeleted, false);
  const tip = sh(repo, 'rev-parse', '--short', 'dsh/keep1').trim();
  assert.equal(tip.length >= 7, true, '分支提交必须还在');
});

ok('空仓库（无 commit）也能建：git 自己 infer --orphan', () => {
  const empty = mkrepo('empty', { commit: false });
  const r = createWorktree({ cwd: empty, taskId: 'e1', baseDir: BASE });
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.existsSync(r.path), true);
  assert.equal(r.base_commit, null);
});

console.log('\nworktree: ' + pass + ' assertions hold');

process.on('exit', () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* 临时目录删不掉不影响结论 */
  }
});
