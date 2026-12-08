/**
 * 本机运行时适配器（Windows 控制面）。
 *
 * 会话怎么驱动、入口怎么探测、子进程瞬退怎么提前报错 —— 全部在 core/acp.mjs，
 * 这里只把返回值映射成控制面需要的形状。
 */

import path from 'node:path';
import { profileArgs, runAcpOnce, resolveDshEntry } from '../../core/acp.mjs';
import { int } from '../../core/config.mjs';

const DEFAULT_TIMEOUT_MS = int('DSH_LOCAL_TIMEOUT_MS', 900000);

export { resolveDshEntry };

/**
 * 跑一次本机 dsh 会话。
 * 返回 { status, text, error, duration_ms, updates, stderr }，不抛异常。
 */
export function runLocalAcp({ prompt, cwd, timeoutMs = DEFAULT_TIMEOUT_MS, agentProfile, agentPatch }) {
  // 起进程的参数只在 core/acp.mjs 里拼一次，控制面与节点共用：profile 与 patch
  // 叠层的拼法一旦分叉，就会出现「本机认、Mac 上不认」这种只在一边复现的差异。
  const args = agentProfile || agentPatch ? profileArgs({ profile: agentProfile || 'acp', patch: agentPatch }) : undefined;
  return runAcpOnce({ prompt, cwd, timeoutMs, args }).then((r) => ({
    status: r.status,
    text: r.text,
    error: r.error,
    duration_ms: r.duration_ms,
    updates: r.updates,
    stderr: r.stderr,
    entry: resolveDshEntry(),
    cwd: cwd || path.resolve('.'),
    agent_profile: agentProfile || 'acp',
  }));
}
