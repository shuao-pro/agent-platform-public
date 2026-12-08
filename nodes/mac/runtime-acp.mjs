/**
 * dsh_next 运行时：在节点上跑一次 DSH 会话（ACP over stdio）。
 *
 * 会话驱动本身在 core/acp.mjs（与控制面共用），这里只负责把过程落成事件：
 * runtime.ready → session.opened → runtime.<update 类型>（前 50 条）→ session.finished。
 * 这些事件是 observe.mjs debug 的时间线原料，所以类型名不能随便改。
 */

import fs from 'node:fs';
import { AcpSession, profileArgs, profileExists, profilesRoot, verifyActivation } from '../../core/acp.mjs';
import { CANCELLED, COMPLETED, FAILED, QUEUED, RUNNING } from './store.mjs';

/**
 * @returns {Promise<{status:string,text:string|null,error:string|null,session_id?:string}>}
 */
export async function runDshTask({ store, task, isCancelled, defaultTimeoutS = 1800 }) {
  const taskId = task.task_id;
  const cwd = task.cwd;
  const textParts = [];
  let updateCount = 0;

  // 用哪个助手跑，是控制面按声明表判定后随任务下发的（agent_profile /
  // agent_patch）。节点不重新判定——它没有计划，判定两遍必然分叉。
  const profile = task.agent_profile || 'acp';
  const patch = task.agent_patch || null;

  // 配错立刻失败，别起一个会退回默认 profile 的子进程：那等于把"我要求了只读
  // 评审"悄悄换成"随便跑了个全权会话"，这比报错危险得多。
  if (!profileExists(profile)) {
    const why = 'agent_profile_missing: ' + profile + ' (looked in ' + profilesRoot() + ')';
    store.emit(taskId, 'agent.profile_missing', { profile, patch, agent: task.agent || null });
    return { status: FAILED, text: null, error: why };
  }
  if (patch) {
    try {
      if (!fs.statSync(patch).isFile()) throw new Error('not a file');
    } catch {
      const why = 'agent_patch_missing: ' + patch;
      store.emit(taskId, 'agent.patch_missing', { profile, patch, agent: task.agent || null });
      return { status: FAILED, text: null, error: why };
    }
  }
  store.emit(taskId, 'agent.selected', { profile, patch, agent: task.agent || null });

  const session = new AcpSession({
    args: profileArgs({ profile, patch }),
    cwd,
    onUpdate: (params) => {
      updateCount += 1;
      const update = (params && params.update) || {};
      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const t = (update.content && update.content.text) || '';
        if (t) textParts.push(t);
      }
      if (updateCount <= 50 && kind) store.emit(taskId, 'runtime.' + kind, { n: updateCount });
    },
  });

  let sessionId = null;
  try {
    const init = await session.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }, 60000);
    store.emit(taskId, 'runtime.ready', { agent: (init.agentInfo && init.agentInfo.name) || null });
    session.notify('notifications/initialized', {});
    const sess = await session.call('session/new', { cwd, mcpServers: [] }, 60000);
    // 叠层没挂上就失败：dsh 对写错的 patch 只打 warning 继续跑，权限是默认的那个。
    // 在发 prompt 之前拦住，"只读评审"才不会悄悄变成全权会话。
    if (patch) await verifyActivation(session);
    sessionId = sess.sessionId;
    store.updateTask(taskId, { session_id: sessionId });
    store.emit(taskId, 'session.opened', { session_id: sessionId });
    if (isCancelled(taskId)) throw new Error('cancelled before prompt');

    const timeoutS = Number(task.timeout_s) || defaultTimeoutS;
    const result = await session.call('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: task.prompt }],
    }, timeoutS * 1000);

    store.emit(taskId, 'session.finished', { stop_reason: result.stopReason, updates: updateCount });
    try {
      await session.call('session/close', { sessionId }, 15000);
    } catch {
      /* 关不掉不影响结论，进程马上就杀 */
    }
    const text = session.text();
    if (isCancelled(taskId)) return { status: CANCELLED, text, error: 'cancelled by request', session_id: sessionId };
    if (result.stopReason === 'end_turn') return { status: COMPLETED, text, error: null, session_id: sessionId };
    return { status: FAILED, text, error: 'stop_reason=' + result.stopReason, session_id: sessionId };
  } catch (err) {
    const text = session.text() || null;
    const why = String((err && err.message) || err);
    if (isCancelled(taskId)) return { status: CANCELLED, text, error: 'cancelled by request', session_id: sessionId };
    // 叠层没挂上：这是配置错，不是任务失败。说清是哪一行，否则下次还是猜。
    if (why.startsWith('profile_not_activated')) {
      store.emit(taskId, 'agent.profile_inactive', { profile, patch, detail: why });
    }
    return { status: FAILED, text, error: why, session_id: sessionId };
  } finally {
    session.close();
  }
}

export { QUEUED, RUNNING };
