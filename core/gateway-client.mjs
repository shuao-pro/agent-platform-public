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

export class GatewayClient {
  constructor({ url, token, timeoutMs = 60000 } = {}) {
    this.url = (url || 'http://127.0.0.1:8800').replace(/\/+$/, '');
    this.token = token || '';
    this.timeoutMs = timeoutMs;
  }

  async call(method, path, body) {
    return fetchJson(this.url + path, {
      method,
      body,
      headers: this.token ? { 'X-DSH-Token': this.token } : {},
      timeoutMs: this.timeoutMs,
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

/** 从环境变量建一个客户端（GW_URL / GW_TOKEN / GW_TIMEOUT_MS）。 */
export function clientFromEnv(overrides) {
  return new GatewayClient(
    Object.assign(
      {
        url: str('GW_URL', 'http://127.0.0.1:8800'),
        token: str('GW_TOKEN', ''),
        timeoutMs: int('GW_TIMEOUT_MS', 60000),
      },
      overrides || {},
    ),
  );
}
