/**
 * Git Worktree 隔离：每个任务一个独立工作树，不做自动合并。
 *
 * 为什么隔离：两个任务同时改同一个仓库时，共享工作区的表现是"谁的 write 最后
 * 落盘谁赢"——失败还看不出原因。worktree 让每个任务从同一个提交起步、各写各的
 * 目录，冲突从"运行期互相覆盖"降级成"合并时 git 自己报冲突"。
 *
 * 为什么不做自动合并：合并策略是人的决定（保留谁的、怎么改），机器硬合要么
 * 冲突要么静默丢改动。这里只保证"隔离 + 事后可查 + 给出合并命令"。
 *
 * 唯一调用点约定：worktree 的建/删/列只走本文件，nodes/ 与 orchestrator/ 不许
 * 自己拼 git worktree（boundaries 里由 R15 断言）。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { WORKTREE_DIR } from './paths.mjs';

const GIT_TIMEOUT_MS = 60000;
const MAX_BUFFER = 8 * 1024 * 1024;

/** 节点/控制面默认的 worktree 根目录（来自 core/paths.mjs 的 RUNTIME/worktrees）。 */
export function worktreeBaseDir() {
  return WORKTREE_DIR;
}

/** 任务 id 落成目录名：只留安全字符，避免 ../ 之类的路径穿越。 */
export function safeName(id) {
  const s = String(id === undefined || id === null ? '' : id)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 64);
  if (!s) throw new Error('worktree: 任务 id 不能为空');
  return s;
}

function git(args, cwd) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
  });
  if (r.error) {
    const code = r.error.code;
    return {
      ok: false,
      status: -1,
      stdout: '',
      stderr: '',
      error: code === 'ENOENT' ? 'git_not_found' : 'git_spawn_failed: ' + String(r.error.message || r.error),
    };
  }
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
    error: r.status === 0 ? null : 'git exit ' + r.status + ': ' + String(r.stderr || '').trim().slice(0, 400),
  };
}

function rev(repo, args) {
  const r = git(args, repo);
  return r.ok ? r.stdout.trim() : null;
}

/**
 * 从任意工作目录定位仓库根。
 * @returns {{ok:boolean, repo?:string, prefix?:string, error?:string}}
 */
export function resolveRepo(cwd) {
  if (!cwd) return { ok: false, error: 'cwd_required' };
  let stat = null;
  try {
    stat = fs.statSync(cwd);
  } catch {
    return { ok: false, error: 'cwd_not_found: ' + cwd };
  }
  if (!stat.isDirectory()) return { ok: false, error: 'cwd_not_directory: ' + cwd };

  const top = git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) {
    // 非仓库或 git 不可用：前者是配置问题，后者是环境问题，必须分清。
    if (top.error === 'git_not_found') return { ok: false, error: 'git_not_found' };
    return { ok: false, error: 'not_a_git_repo: ' + cwd };
  }
  const repo = top.stdout.trim();
  // --show-prefix 是"cwd 相对仓库根"的路径（带尾斜杠，根目录时为空串）。
  // 必须在 cwd 里跑——在 repo 里跑永远返回空串，子目录任务就会落在 worktree 根，
  // 把用户的目录结构拍平。git 输出一律正斜杠，落盘时再按平台拆。
  const prefix = (rev(cwd, ['rev-parse', '--show-prefix']) || '').replace(/\/+$/, '');
  return { ok: true, repo, prefix };
}

/** dirty 的基准仓不会把未提交改动带进 worktree（worktree 从 HEAD 起步），所以要留痕。 */
function dirtyCount(repo) {
  const r = git(['status', '--porcelain'], repo);
  if (!r.ok) return -1;
  return r.stdout.split('\n').filter((l) => l.trim().length > 0).length;
}

/** @returns {{ok:boolean, entries?:Array, error?:string}} */
export function listWorktrees({ cwd, repo } = {}) {
  const root = repo || (cwd ? resolveRepo(cwd) : null);
  const repoPath = typeof root === 'string' ? root : root && root.ok ? root.repo : null;
  if (!repoPath) return { ok: false, error: (root && root.error) || 'repo_required' };

  const r = git(['worktree', 'list', '--porcelain'], repoPath);
  if (!r.ok) return { ok: false, error: r.error };

  const entries = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice('worktree '.length), head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'bare') cur.bare = true;
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('locked')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
  }
  if (cur) entries.push(cur);
  return { ok: true, repo: repoPath, entries };
}

/**
 * 为一次任务建独立 worktree。
 *
 * 幂等：同一个 task_id 重复进来（重试、控制面重放）复用同一目录与分支，
 * 不新建、也不清空——上一轮的改动留在那里，重试能看到自己上次写了什么。
 */
export function createWorktree({ cwd, taskId, baseDir, branchPrefix = 'dsh/' } = {}) {
  let id;
  try {
    id = safeName(taskId);
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
  if (!cwd) return { ok: false, error: 'cwd_required' };

  const found = resolveRepo(cwd);
  if (!found.ok) return { ok: false, error: found.error };

  const repo = found.repo;
  const prefix = found.prefix || '';
  const base = baseDir ? path.resolve(baseDir) : worktreeBaseDir();
  const repoName = safeName(path.basename(repo) || 'repo');
  const wtPath = path.join(base, repoName + '__' + id);
  const branch = branchPrefix + id;

  try {
    fs.mkdirSync(base, { recursive: true });
  } catch (err) {
    return { ok: false, error: 'worktree_base_unwritable: ' + String(err.message || err) };
  }

  const dirtyBefore = dirtyCount(repo);
  const after = (reused) => ({
    ok: true,
    path: wtPath,
    // 任务的 cwd 可能是仓库子目录，运行时也要落在 worktree 的对应子目录里。
    workdir: prefix ? path.join(wtPath, ...prefix.split('/')) : wtPath,
    branch,
    repo,
    base_commit: rev(repo, ['rev-parse', 'HEAD']),
    prefix,
    reused,
    dirty: dirtyBefore > 0,
    dirty_count: dirtyBefore,
    base,
  });

  const existing = listWorktrees({ repo });
  const known = existing.ok ? existing.entries.find((e) => path.resolve(e.path) === path.resolve(wtPath)) : null;
  if (known) {
    if (known.branch && known.branch !== branch) {
      return { ok: false, error: 'worktree_branch_mismatch: ' + known.branch + ' != ' + branch };
    }
    return after(true);
  }
  if (fs.existsSync(wtPath)) {
    // 目录在、但不是本仓库登记的 worktree：不删别人的东西。
    return { ok: false, error: 'worktree_path_exists_not_registered: ' + wtPath };
  }

  const branchExists = git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], repo).ok;
  // 不传 commit-ish：有提交时等价于 HEAD，空仓库时 git 会自己 infer --orphan。
  const args = branchExists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath];
  const added = git(args, repo);
  if (!added.ok) return { ok: false, error: 'worktree_add_failed: ' + (added.error || 'unknown') };

  return after(false);
}

/**
 * 删掉一个 worktree。默认连分支一起删（隔离产物"用完即弃"），
 * 但合并前不要删——分支是唯一还剩改动的地方。
 */
export function removeWorktree({ cwd, repo, path: wtPath, branch, force = true, keepBranch = false } = {}) {
  const root = repo || (cwd ? resolveRepo(cwd) : null);
  const repoPath = typeof root === 'string' ? root : root && root.ok ? root.repo : null;
  if (!repoPath) return { ok: false, error: (root && root.error) || 'repo_required' };
  if (!wtPath) return { ok: false, error: 'path_required' };

  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(wtPath);
  const removed = git(args, repoPath);
  if (!removed.ok) return { ok: false, error: 'worktree_remove_failed: ' + (removed.error || 'unknown'), repo: repoPath };

  let branchDeleted = false;
  if (branch && !keepBranch) {
    branchDeleted = git(['branch', '-D', branch], repoPath).ok;
  }
  return { ok: true, repo: repoPath, path: wtPath, branchDeleted };
}

/** 清掉已被手工删除目录的登记项（git worktree prune）。 */
export function pruneWorktrees({ cwd, repo } = {}) {
  const root = repo || (cwd ? resolveRepo(cwd) : null);
  const repoPath = typeof root === 'string' ? root : root && root.ok ? root.repo : null;
  if (!repoPath) return { ok: false, error: (root && root.error) || 'repo_required' };
  const r = git(['worktree', 'prune'], repoPath);
  return r.ok ? { ok: true, repo: repoPath } : { ok: false, error: r.error };
}

/** 只列本平台建的（分支前缀 dsh/），避免把用户自己的 worktree 卷进来。 */
export function listOwn({ cwd, repo, branchPrefix = 'dsh/' } = {}) {
  const r = listWorktrees({ cwd, repo });
  if (!r.ok) return r;
  return { ok: true, repo: r.repo, entries: r.entries.filter((e) => e.branch && e.branch.startsWith(branchPrefix)) };
}
