/**
 * 仓库路径的唯一来源。
 *
 * 之前每个脚本都自己算 HERE/ROOT，搬家时漏改一处就跑不通。现在只有这里
 * 认识目录结构，其他模块一律 import。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.dirname(CORE_DIR);

/**
 * 数据根目录。开发/控制面默认落在仓库内的 runtime/；
 * 部署到执行节点时由 DSH_AGENT_HOME 指到 ~/AgentPlatform，
 * 这样代码目录（安装包）和数据目录（台账、日志、产物）彼此独立，
 * 升级只需替换代码目录。
 */
export const RUNTIME = process.env.DSH_AGENT_HOME
  ? path.resolve(process.env.DSH_AGENT_HOME)
  : path.join(REPO, 'runtime');
export const AGENT_HOME = RUNTIME;
export const STATE_DIR = path.join(RUNTIME, 'state');
export const LOG_DIR = path.join(RUNTIME, 'logs');
export const WORKSPACE_DIR = path.join(RUNTIME, 'workspaces');
export const BUILD_DIR = path.join(RUNTIME, 'build');
export const ARTIFACT_DIR = path.join(RUNTIME, 'artifacts');
/**
 * 每个任务一个 git worktree 的落地根目录。
 * 放在数据目录而不是仓库里：worktree 是运行时产物，不该出现在被隔离的那个仓库
 * 的工作区里（否则用户 git status 会看到自己的任务目录）。
 */
export const WORKTREE_DIR = process.env.DSH_WORKTREE_HOME
  ? path.resolve(process.env.DSH_WORKTREE_HOME)
  : path.join(RUNTIME, 'worktrees');
export const PROTOCOL_DIR = path.join(REPO, 'protocol');
export const PLANS_DIR = path.join(REPO, 'orchestrator', 'plans');
export const isWindows = process.platform === 'win32';

/** 相对仓库根的展示路径，日志里比绝对路径好读。 */
export function rel(p) {
  const r = path.relative(REPO, p);
  return r.startsWith('..') ? p : r;
}
