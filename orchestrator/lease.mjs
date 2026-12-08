/**
 * 租约与失联判定（控制面一侧）。
 *
 * 这里只有纯函数：输入「上次联系上节点的时刻」和「节点刚报回来的那一行」，
 * 输出「现在该怎么看待这条在飞的任务」。
 *
 * 做成纯函数不是因为优雅，而是因为这是本层唯一一处「判错了会把一条跑了
 * 半小时的任务重跑一遍」的地方。重跑的代价是副作用翻倍 —— 所以判定必须
 * 能单独测，而不是埋在轮询循环里靠跑真任务来碰运气。
 *
 * 三分法（关键）：
 *   ok      —— 刚联系上，心跳新鲜
 *   suspect —— 联系不上，或联系上了但活心跳停了
 *   （没有 failed）—— 失联不是失败。活可能还在节点上跑，重试等于把同一份
 *                     副作用再放一遍。suspect 是「不知道」，等它自己变清楚。
 */

import { int } from '../core/config.mjs';

/** 连续多久拿不到活心跳就认为「不知道它怎么样了」。协议层同一份数字是 45000。 */
export const SUSPECT_AFTER_MS = int('ORCHESTRATOR_SUSPECT_AFTER_MS', 45000);

/**
 * @param {object} p
 * @param {number} p.lastSeenMs 控制面最后一次成功联系上这个节点的时刻（0 = 从未）
 * @param {object|null} p.row   节点刚返回的任务行（联系失败时传 null）
 * @param {number} [p.nowMs]
 * @param {number} [p.suspectAfterMs]
 * @returns {{state:'ok'|'suspect', reason:string|null, age_ms:number, detail:string|null, fence:'contact'|'lease'|null}}
 */
export function assessContact({ lastSeenMs = 0, row = null, nowMs = Date.now(), suspectAfterMs = SUSPECT_AFTER_MS } = {}) {
  const seenAge = lastSeenMs ? Math.max(0, nowMs - lastSeenMs) : Infinity;

  // 1) 联系不上：控制面自己这边的证据（这是唯一不依赖节点配合的判据）。
  if (!lastSeenMs || seenAge > suspectAfterMs) {
    return {
      state: 'suspect',
      reason: 'unreachable',
      age_ms: Number.isFinite(seenAge) ? Math.round(seenAge) : -1,
      detail: Number.isFinite(seenAge) ? 'no contact for ' + Math.round(seenAge / 1000) + 's' : 'never contacted',
      fence: 'contact',
    };
  }

  // 2) 联系上了，但它自己报的活心跳停了 —— 节点活着、worker 卡住了。
  //    与 1) 分开是因为处理方式不同：1) 等网络，2) 值得让人看一眼。
  //    缺 heartbeat_at（老台账行、刚迁移完）不算失联：没有证据就不能定罪。
  const running = row && row.status === 'running';
  const beat = row && row.heartbeat_at !== null && row.heartbeat_at !== undefined ? Number(row.heartbeat_at) * 1000 : null;
  if (running && beat !== null && nowMs - beat > suspectAfterMs) {
    const age = Math.round(nowMs - beat);
    return {
      state: 'suspect',
      reason: 'lease_stalled',
      age_ms: age,
      detail: 'node reachable but last heartbeat ' + Math.round(age / 1000) + 's ago',
      fence: 'lease',
    };
  }

  return { state: 'ok', reason: null, age_ms: Math.round(seenAge), detail: null, fence: null };
}

/** 给人看的一句话。observe/debug 与日志共用，避免两处措辞不一致。 */
export function describeSuspect(contact) {
  if (!contact || contact.state !== 'suspect') return '';
  return 'suspect(' + contact.reason + '): ' + (contact.detail || '');
}

/** 这条任务在台账里该不该显示成 suspect（suspect 只覆盖非终态）。 */
export function suspectable(status) {
  return status === 'running' || status === 'submitted' || status === 'suspect' || status === 'verifying';
}
