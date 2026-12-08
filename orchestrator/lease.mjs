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
 *
 * 但「等」不能是无限的：节点失联时就没人再推进这条任务，计划会一直挂到墙钟
 * 预算用完，而「挂到超时」既不是完成也不是失败，等于把判断留给了时间。所以
 * 这里还有第二件事：**升级阶梯**（decideSuspect）。触发条件是证据，不是心情：
 *
 *   requeue —— 节点答了「我没有这条任务」（404 task_not_found）。没有执行，
 *              就没有副作用在跑，重排是安全的。这是唯一一条不需要等到预算的
 *              升级路径，因为它有节点自己的回答作证。
 *   wait    —— 还没到「节点自己的 timeout_s + 宽限」。节点的 runtime 会超时杀进程，
 *              所以到点之前「它可能还在跑」是合法假设。
 *   reclaim —— 到了预算：请节点把任务取消掉。取消是幂等的，而且取消成功之后
 *              状态就是**已知**的（是我们停的），比继续猜诚实。
 *   orphan  —— 连取消都做不到（节点彻底联系不上）：照实记「不知道」，绝不写
 *              failed —— failed 声称我们知道了结果，而我们并不知道。
 */

import { int, str } from '../core/config.mjs';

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

/* ------------------------------------------------------- 升级阶梯（自动策略） */

/**
 * auto：按证据升级（默认）。off：只标记 suspect，永远等 —— 保留旧行为，
 * 用于 A/B 对比和「这条计划我就是要人盯着」的场合。
 */
export const SUSPECT_POLICY = str('ORCHESTRATOR_SUSPECT_POLICY', 'auto');

/** 节点自己的 timeout_s 到点之后再多给这么久：杀进程、落库、回心跳都要时间。 */
export const GRACE_MS = int('ORCHESTRATOR_SUSPECT_GRACE_MS', 60000);

/**
 * 就算任务 timeout_s 很小，也至少「不知道」这么久才动手。
 * 刚丢一个轮询不等于它没在跑 —— 网络抖一下就取消别人的活，比多等五分钟糟得多。
 */
export const MIN_MS = int('ORCHESTRATOR_SUSPECT_MIN_MS', 300000);

/**
 * 「节点不可能还在跑这条任务」的最早时刻。两个约束取较晚的那个：
 *   1. 它自己的 timeout_s 已经过完（节点会杀进程，所以到点前「可能还在跑」成立）；
 *   2. 我们已经不知道了至少 MIN_MS（不因为一个小 timeout_s 就秒取消）。
 * 返回 null 表示算不出来 —— 那就永远等，不猜。
 */
export function suspectDeadline({ task = {}, startedAt = null, suspectSince = null, graceMs = GRACE_MS, minMs = MIN_MS } = {}) {
  const timeoutMs = (Number(task.timeout_s) || 900) * 1000;
  const byRuntime = startedAt ? startedAt + timeoutMs + graceMs : Infinity;
  const byUnknown = suspectSince ? suspectSince + minMs : Infinity;
  const d = Math.max(byRuntime, byUnknown);
  return Number.isFinite(d) ? Math.round(d) : null;
}

/**
 * 失联之后该做什么。纯函数，输入全是证据与时间，输出只有一个动作。
 *
 * @param {object} p
 * @param {object|null} p.contact      assessContact 的结论
 * @param {object} [p.task]            计划里的任务（只读 timeout_s）
 * @param {number|null} [p.startedAt]  这次执行开始的时刻
 * @param {number|null} [p.suspectSince]
 * @param {number} [p.nowMs]
 * @param {{reachable?:boolean, forgotten?:boolean}} [p.evidence]
 *        reachable —— 刚才那次探测节点答话了（哪怕答的是 404）
 *        forgotten —— 节点明确说不知道这条任务
 * @param {boolean} [p.retryOnSuspect] 计划/任务显式声明可重入
 * @param {string} [p.policy]
 * @returns {{action:'wait'|'requeue'|'reclaim', reason:string, deadline_ms:number|null, age_ms:number, detail:string}}
 */
export function decideSuspect(p = {}) {
  const nowMs = p.nowMs === undefined ? Date.now() : p.nowMs;
  const policy = p.policy || SUSPECT_POLICY;
  const contact = p.contact || null;
  const ev = p.evidence || {};
  const since = p.suspectSince || (contact && contact.since) || null;
  const age = since ? Math.max(0, Math.round(nowMs - since)) : 0;
  const deadline = suspectDeadline({ task: p.task, startedAt: p.startedAt, suspectSince: since });
  const base = { action: 'wait', reason: 'waiting', deadline_ms: deadline, age_ms: age, detail: '' };

  if (!contact || contact.state !== 'suspect') return { ...base, reason: 'not_suspect' };
  if (policy === 'off') return { ...base, reason: 'policy_off' };

  // 1) 最强的证据：节点活着，而且它根本没有这条任务。没有执行，就没有副作用在跑。
  if (ev.reachable && ev.forgotten) {
    return { ...base, action: 'requeue', reason: 'node_forgot_task', detail: 'node answered task_not_found' };
  }

  // 2) 还没到「节点自己的超时 + 宽限」：等。等是默认动作，不是失败。
  if (deadline === null || nowMs < deadline) {
    return { ...base, reason: 'within_budget', detail: deadline === null ? 'no deadline computable' : 'budget until ' + new Date(deadline).toISOString() };
  }

  // 3) 计划/任务显式声明可重入：宁可重跑也不卡住。这是唯一会重放副作用的分支，
  //    所以必须由写计划的人写出来，不能是默认。
  if (p.retryOnSuspect) {
    return { ...base, action: 'requeue', reason: 'budget_exhausted_optin', detail: 'plan/task declared retry_on_suspect' };
  }

  // 4) 到预算了：把结论要回来。取消是幂等的；取消成功之后状态是已知的。
  //    取消也要不到时，由调用方记 orphan —— 那是「不知道」，不是 failed。
  return { ...base, action: 'reclaim', reason: 'budget_exhausted', detail: 'past node timeout + grace' };
}

/** 给人看的一行，日志与界面共用。 */
export function describePolicy(decision) {
  if (!decision) return '';
  const extra = decision.detail ? ' — ' + decision.detail : '';
  return decision.action + '(' + decision.reason + ')' + extra;
}
