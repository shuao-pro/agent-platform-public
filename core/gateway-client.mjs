/**
 * 执行节点（Gateway）的 HTTP 客户端。
 *
 * 只有一个入口，四个调用方（编排器 / observe / check / cli）共用，
 * 免得每个脚本各写一份 fetch + 错误处理。
 *
 * 用 node:http 而不是全局 fetch：Windows 上 fetch 之后调 process.exit()
 * 会撞 libuv 的 UV_HANDLE_CLOSING 断言，脚本化使用时非常吵。
 */

import { fetchJson } from './http.mjs';
import { openEventStream } from './sse.mjs';
import { str, int } from './config.mjs';
import { controlNode, tlsOf } from './nodes.mjs';

export class GatewayClient {
  /**
   * tls/pin 是可选的传输层参数：给 https 节点用（证书从哪来、要不要校验指纹）。
   * 它们跟着客户端走而不是跟着每次 call 走 —— 一次连接里证书只有一个。
   */
  constructor({ url, token, timeoutMs = 60000, tls = null, pin = '' } = {}) {
    this.url = (url || 'http://127.0.0.1:8800').replace(/\/+$/, '');
    this.token = token || '';
    this.timeoutMs = timeoutMs;
    this.tls = tls || null;
    this.pin = pin || '';
  }

  async call(method, path, body) {
    return fetchJson(this.url + path, {
      method,
      body,
      headers: this.token ? { 'X-DSH-Token': this.token } : {},
      timeoutMs: this.timeoutMs,
      tls: this.tls || undefined,
      pin: this.pin || undefined,
    });
  }

  /** 失败即抛，调用方不必每次判 status。 */
  async must(method, path, body) {
    const r = await this.call(method, path, body);
    if (r.status === 0) throw new Error('gateway unreachable: ' + (r.error || 'unknown'));
    if (r.status >= 400) {
      throw new Error('gateway ' + r.status + ': ' + String(r.text || '').slice(0, 300));
    }
    return r.json;
  }

  health() {
    return this.must('GET', '/health');
  }

  registerWorker(runtime) {
    return this.must('POST', '/register_worker', { runtime });
  }

  submitTask(body) {
    return this.must('POST', '/submit_task', body);
  }

  getTask(taskId) {
    return this.must('GET', '/get_task?task_id=' + encodeURIComponent(taskId));
  }

  getResult(taskId) {
    return this.must('GET', '/get_result?task_id=' + encodeURIComponent(taskId));
  }

  getLogs(taskId, limit) {
    return this.must('GET', '/get_logs?task_id=' + encodeURIComponent(taskId) + '&limit=' + (limit || 200));
  }

  /** 控制面对 verifying 任务的判定回写（节点据此落终态）。 */
  resolveVerification(taskId, { verdict, reason } = {}) {
    return this.must('POST', '/resolve_verification', {
      task_id: taskId,
      verdict,
      reason: reason || '',
    });
  }

  /**
   * 订阅这个节点的事件流。
   *
   * 返回 { ready, done, close }：done 在流断开时 resolve（带原因），
   * 调用方据此决定重连。事件本身通过 onEvent 回调交付。
   */
  events({ since = 0, taskId, onEvent, onOpen, onError, idleTimeoutMs } = {}) {
    // since:'latest' 只订阅从现在起的新事件；数字则是断线续传的游标。
    const cursor = typeof since === 'string' ? since : String(Number(since) || 0);
    let url = this.url + '/events?since=' + encodeURIComponent(cursor);
    if (taskId) url += '&task_id=' + encodeURIComponent(taskId);
    return openEventStream(url, {
      headers: this.token ? { 'X-DSH-Token': this.token } : {},
      onEvent,
      onOpen,
      onError,
      idleTimeoutMs,
      tls: this.tls || undefined,
      pin: this.pin || undefined,
    });
  }

  cancelTask(taskId) {
    return this.must('POST', '/cancel_task', { task_id: taskId });
  }

  listTasks(limit) {
    return this.must('GET', '/list_tasks?limit=' + (limit || 20));
  }

  /** Worker 注册表：谁在跑、最后心跳什么时候。以前只能靠 ps 猜。 */
  listWorkers() {
    return this.must('GET', '/list_workers');
  }

  /** 删掉一次任务的隔离工作树（默认连分支一起删，keepBranch 时保留分支）。 */
  removeWorktree(taskId, { keepBranch = false } = {}) {
    return this.must('POST', '/remove_worktree', { task_id: taskId, keep_branch: keepBranch });
  }

  listArtifacts(taskId) {
    return this.must('GET', '/list_artifacts?task_id=' + encodeURIComponent(taskId));
  }

  getArtifact(taskId, artifactPath) {
    return this.must(
      'GET',
      '/get_artifact?task_id=' + encodeURIComponent(taskId) + '&path=' + encodeURIComponent(artifactPath),
    );
  }
}

/**
 * 建一个客户端。地址与令牌由 core/nodes.mjs 一处解析：
 * 环境变量 > nodes.json > 本机默认。这里不再写任何内网地址或令牌
 * —— 出厂默认值里带别人的 IP 和一枚真令牌，是这次要修掉的根源。
 */
export function clientFromEnv(overrides) {
  const conf = controlNode();
  return new GatewayClient(
    Object.assign(
      {
        url: conf.url,
        token: conf.token,
        timeoutMs: int('GW_TIMEOUT_MS', 60000),
        tls: tlsOf(conf),
        pin: conf.pin,
      },
      overrides || {},
    ),
  );
}

/** 解析出来的连接信息（ap doctor / check.mjs 用它把「连的是谁」打出来）。 */
export function connectionInfo() {
  return controlNode();
}
