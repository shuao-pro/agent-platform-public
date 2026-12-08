/**
 * 控制面的事件订阅：一条长连接 + 断线续传 + 退避重连。
 *
 * 为什么要单独一个文件：重连逻辑（光标、退避、避免重连风暴）如果散在
 * 编排器主循环里，会跟调度逻辑搅在一起，很难单测也很难看懂。
 *
 * 设计取舍：
 *   - **不做消息队列**：事件只是「有变化了」的提示，控制面收到后仍然去
 *     get_task/get_result 拿权威状态。这样即使丢事件也不会误判——
 *     丢事件退化成轮询，而不是变成错误结论。
 *   - since 游标持久化在内存：进程重启后从头回放（节点保留全部事件），
 *     反正是拉模型，重复事件按 seq 去重即可。
 */

import { openEventStream } from '../core/sse.mjs';
import { int } from '../core/config.mjs';

const RECONNECT_BASE_MS = int('ORCHESTRATOR_SSE_RECONNECT_MS', 500);
const RECONNECT_MAX_MS = int('ORCHESTRATOR_SSE_RECONNECT_MAX_MS', 8000);

/**
 * @param gw       GatewayClient（用它的 events()）
 * @param onEvent  收到事件时调用（已按 seq 去重）
 * @param log      日志函数
 * @returns { close(), state() }
 */
export function connectEvents(gw, { onEvent, log = () => {}, onOpen, onDrop } = {}) {
  let closed = false;
  let stream = null;
  let attempt = 0;
  // 第一次连只订阅「从现在开始」的事件：控制面只关心自己派出去的活，
  // 从 0 回放会把节点历史上千条事件全灌一遍（实测 2019 条），既慢又没意义。
  // 断线之后就换成数字游标续传。
  let lastSeq = 'latest';
  let connected = false;
  let delivered = 0;
  let reconnects = 0;
  let lastError = null;
  let retryTimer = null;
  let firstConnect = true;

  const start = () => {
    if (closed) return;
    try {
      stream = gw.events({
        since: lastSeq,
        onOpen: () => {
          connected = true;
          attempt = 0;
          if (firstConnect) {
            firstConnect = false;
            log('events subscribed (live only)');
          } else {
            log('events reconnected (since ' + lastSeq + ')');
          }
          if (onOpen) onOpen({ since: lastSeq });
        },
        onEvent: (ev) => {
          // 流自身的控制帧不交给业务回调：stream.open 是握手（已由 onOpen 反映），
          // stream.error 是服务端回放失败。混进去会让每个调用方都得自己挑拣，
          // 而漏挑一次的表现就是「多收到一条没有 task_id 的事件」。
          if (ev.event === 'stream.open') {
            // 握手带服务端解析出的起始游标（since=latest 会变成具体 seq）。
            // 不接住它，刚连上就断线会用 'latest' 再要一次，或退化成从 0 回放。
            if (ev.data && Number.isFinite(Number(ev.data.since))) {
              const base = Number(ev.data.since);
              if (lastSeq === 'latest' || base > Number(lastSeq || 0)) lastSeq = base;
            }
            return;
          }
          if (ev.event === 'stream.error') {
            log('stream error: ' + JSON.stringify(ev.data || null).slice(0, 160));
            return;
          }
          const seq = Number(ev.id);
          if (!Number.isFinite(seq)) return; // 没有 seq 就不是节点事件
          // 服务端已经去重，这里再挡一次：重连窗口内同一个 seq 可能被回放两遍。
          if (seq <= Number(lastSeq === 'latest' ? 0 : lastSeq)) return;
          lastSeq = seq;
          delivered += 1;
          try {
            onEvent(ev);
          } catch (err) {
            // 单个事件处理出错不能掀掉整条流。
            log('event handler failed: ' + String((err && err.message) || err).slice(0, 140));
          }
        },
        onError: (reason) => {
          const wasConnected = connected;
          connected = false;
          lastError = reason;
          if (closed) return;
          if (wasConnected && onDrop) onDrop(reason);
          reconnects += 1;
          const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt, 4));
          attempt += 1;
          if (reconnects <= 3) log('events dropped (' + JSON.stringify(reason).slice(0, 100) + '), retry in ' + delay + 'ms');
          retryTimer = setTimeout(start, delay);
          if (typeof retryTimer.unref === 'function') retryTimer.unref();
        },
      });
    } catch (err) {
      // 连构造函数都抛（比如 URL 不合法）时不要留死循环。
      lastError = { error: String((err && err.message) || err) };
      closed = true;
    }
  };

  start();

  return {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      if (stream) stream.close();
    },
    state() {
      return { connected, lastSeq, delivered, reconnects, lastError };
    },
  };
}
