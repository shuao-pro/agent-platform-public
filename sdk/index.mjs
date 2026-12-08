/**
 * Agent Platform SDK —— 给「另一个 agent」用的客户端。
 *
 * 它只做一件事：把平台已经有的两个 HTTP 面（L1 控制台的 /api/*、L3 节点的 /tasks）
 * 包成函数调用，让调用方不必拼 URL、不必记响应形状、不必自己写轮询。
 *
 * 三条刻意的边界（由 R26 / R27 机检，见 protocol/boundaries.json）：
 *
 *   1. **只当客户端。** 不 spawn 编排器、不 import orchestrator、不碰 ACP。
 *      跑计划永远是 POST /api/plan/:id/run —— 一旦 SDK 自己调度，就会出现
 *      第三个台账写入者，而「谁写的」恰恰是这个平台最不想猜的事。
 *   2. **不算统计。** 关键路径、并行度、失联判定都随 /api/plan/:id 一起返回，
 *      SDK 只搬运。两处各算一遍必然漂移（README 里那句「比没有入口更糟」）。
 *   3. **不读台账。** 状态只来自 HTTP 回答；SDK 不知道 runtime/state 长什么样。
 *
 * 错误信息一律英文：库的异常是 API 的一部分，不是界面文案，不该跟着 --lang 变。
 */

import fs from 'node:fs';
import path from 'node:path';

import { fetchJson, fetchBytes } from '../core/http.mjs';
import { loadProtocol } from '../core/protocol.mjs';
import { checkPlanDoc, planIdOf, readPlan } from '../core/plan.mjs';
import { openEventStream } from '../core/sse.mjs';
import { GatewayClient, clientFromEnv } from '../core/gateway-client.mjs';
import { PLANS_DIR, PROTOCOL_DIR } from '../core/paths.mjs';
import { str, int } from '../core/config.mjs';

export const SDK_VERSION = '1.0.0';

/** 一个错误，三条信息：人读的句子、HTTP 状态、机器可判的 code。 */
export class SdkError extends Error {
  constructor(message, { status = 0, code = '', body = null } = {}) {
    super(message);
    this.name = 'SdkError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const DEFAULTS = {
  consoleUrl: 'http://127.0.0.1:8790',
  timeoutMs: 15000,
  pollMs: 500,
  waitMs: 10 * 60 * 1000,
};

function trimSlash(u) {
  return String(u || '').replace(/\/+$/, '');
}

/** 从环境里拿默认值：同一个变量名，CLI / 控制台 / SDK 不能各认一套。 */
function envDefaults() {
  return {
    consoleUrl: str('CONSOLE_URL', ''),
    consolePort: int('CONSOLE_PORT', 0),
    token: str('CONSOLE_TOKEN', ''),
  };
}

export class Platform {
  /**
   * @param {object}  [opts]
   * @param {string}  [opts.url]        控制台地址，如 http://127.0.0.1:8790
   * @param {string}  [opts.token]      CONSOLE_TOKEN
   * @param {number}  [opts.timeoutMs]  单次请求上限
   * @param {string}  [opts.nodeUrl]    执行节点地址（默认沿用 GW_URL）
   * @param {string}  [opts.nodeToken]  节点令牌（默认沿用 GW_TOKEN）
   * @param {string}  [opts.plansDir]   写计划时的目录（默认 orchestrator/plans）
   */
  constructor(opts = {}) {
    const env = envDefaults();
    const url = opts.url || env.consoleUrl || (env.consolePort ? 'http://127.0.0.1:' + env.consolePort : DEFAULTS.consoleUrl);
    this.url = trimSlash(url);
    this.token = opts.token !== undefined ? opts.token : env.token;
    this.timeoutMs = opts.timeoutMs || DEFAULTS.timeoutMs;
    this.plansDir = opts.plansDir || PLANS_DIR;
    this.node = opts.node
      ? new GatewayClient({ url: opts.nodeUrl, token: opts.nodeToken, timeoutMs: opts.timeoutMs })
      : clientFromEnv(opts.nodeUrl || opts.nodeToken ? { url: opts.nodeUrl, token: opts.nodeToken } : undefined);
  }

  /**
   * 找到正在跑的控制台。
   *
   * 为什么需要它：一键启动在白占用时会顺延端口（本机 8790 长期被反代占着，
   * 实际是 8792），写死端口的调用方只能靠人告诉它。这里按 /api/meta 的回答认人：
   * 只认 name === 'agent-platform console'，避免把别人的服务当成平台。
   */
  static async discover(opts = {}) {
    const host = opts.host || '127.0.0.1';
    const from = opts.from || 8790;
    const span = opts.span || 20;
    const timeoutMs = opts.timeoutMs || 400;
    const token = opts.token !== undefined ? opts.token : envDefaults().token;
    for (let port = from; port < from + span; port += 1) {
      const p = new Platform({ url: 'http://' + host + ':' + port, token, timeoutMs });
      try {
        const meta = await p.meta();
        if (meta && meta.name === 'agent-platform console') return p;
      } catch {
        /* 这个端口没人，或者不是平台：继续下一个 */
      }
    }
    throw new SdkError('no console on ' + host + ':' + from + '..' + (from + span - 1) + ' — start one with "ap start"', { code: 'no_console' });
  }

  // ── HTTP 底座 ────────────────────────────────────────────
  apiUrl(tail) {
    const url = this.url + tail;
    if (!this.token) return url;
    return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(this.token);
  }

  async request(method, tail, { body, timeoutMs } = {}) {
    const r = await fetchJson(this.apiUrl(tail), {
      method,
      body,
      timeoutMs: timeoutMs || this.timeoutMs,
    });
    if (r.status === 0) {
      throw new SdkError(
        'console unreachable at ' + this.url + ' (' + (r.error || 'unknown') + ') — start one with "ap start"',
        { code: 'unreachable', body: r.json },
      );
    }
    if (r.status >= 400) {
      const b = r.json || {};
      const code = b.error || 'http_' + r.status;
      // 401 单独说清：这是令牌问题，不是「服务没起」。
      const hint = r.status === 401 ? ' (console token mismatch: set CONSOLE_TOKEN or pass { token })' : '';
      throw new SdkError(method + ' ' + tail + ' -> ' + r.status + ' ' + code + hint, {
        status: r.status,
        code,
        body: b,
      });
    }
    return r.json;
  }

  // ── 控制台：计划 ─────────────────────────────────────────
  meta() {
    return this.request('GET', '/api/meta');
  }

  async plans() {
    const r = await this.request('GET', '/api/plans');
    return r.plans || [];
  }

  /** 计划详情。关键路径、并行度、失联数都在这里，SDK 不重算。 */
  plan(id) {
    return this.request('GET', '/api/plan/' + encodeURIComponent(id));
  }

  /**
   * 起一次运行。
   *
   * wait 的时候轮询 /api/plan/:id（而不是自己维护状态）：计划是否收尾由控制台说，
   * SDK 只判断「progress.final」。超时抛 SdkError('timeout')，并把最后一次详情挂在 body 上，
   * 调用方据此决定是继续等还是停下。
   */
  async run(id, { wait = false, timeoutMs = DEFAULTS.waitMs, pollMs = DEFAULTS.pollMs, signal } = {}) {
    const started = await this.request('POST', '/api/plan/' + encodeURIComponent(id) + '/run');
    if (!wait) return started;
    const detail = await this.wait(id, { timeoutMs, pollMs, signal });
    return Object.assign({}, started, { detail });
  }

  /** 等一个计划收尾；不负责启动它。 */
  async wait(id, { timeoutMs = DEFAULTS.waitMs, pollMs = DEFAULTS.pollMs, signal } = {}) {
    const t0 = Date.now();
    let last = null;
    for (;;) {
      if (signal && signal.aborted) throw new SdkError('aborted while waiting for ' + id, { code: 'aborted' });
      last = await this.plan(id);
      if (last && last.progress && last.progress.final) return last;
      if (Date.now() - t0 >= timeoutMs) {
        throw new SdkError(
          'timed out after ' + timeoutMs + 'ms waiting for ' + id + ' (progress ' + (last && last.progress ? last.progress.done + '/' + last.progress.total : '?') + ')',
          { code: 'timeout', body: last },
        );
      }
      await sleep(pollMs, signal);
    }
  }

  stop(id) {
    return this.request('POST', '/api/plan/' + encodeURIComponent(id) + '/stop');
  }

  logs(id, { since = 0 } = {}) {
    return this.request('GET', '/api/plan/' + encodeURIComponent(id) + '/log?since=' + encodeURIComponent(since));
  }

  /** 合并时间线：{ plan_id, events, node_errors, window }。节点不可达时 node_errors 有值。 */
  timeline(id) {
    return this.request('GET', '/api/plan/' + encodeURIComponent(id) + '/timeline');
  }

  async artifacts(id) {
    const r = await this.request('GET', '/api/plan/' + encodeURIComponent(id) + '/artifacts');
    return r.files || [];
  }

  /**
   * 读一个产物。
   *
   * 文本返回 { text }，二进制返回 { buffer } —— 由 Content-Type 决定，不由扩展名猜。
   * 上限默认 8MB：SDK 是给 agent 用的，一个 2GB 的块设备镜像不该往上下文里塞。
   */
  async artifact(id, rel, { maxBytes = 8 * 1024 * 1024 } = {}) {
    // 两种写法都收：字符串（相对计划产物根）与 artifacts() 返回的那种 { task_id, rel }。
    // 后端要的是后者拼起来的那条路径，写错就只会得到 404 —— 不如在这里拼好。
    const relPath = typeof rel === 'string' ? rel : path.posix.join(String(rel.task_id), String(rel.rel));
    const url = this.apiUrl('/api/plan/' + encodeURIComponent(id) + '/artifact?path=' + encodeURIComponent(relPath));
    const r = await fetchBytes(url, { timeoutMs: this.timeoutMs, maxBytes });
    if (r.error === 'too_large') throw new SdkError('artifact ' + relPath + ' exceeds ' + maxBytes + ' bytes', { code: 'too_large' });
    if (r.error) throw new SdkError('artifact ' + relPath + ': ' + r.error, { code: r.error });
    if (r.status >= 400) {
      let body = null;
      try {
        body = JSON.parse(r.body.toString('utf8'));
      } catch {
        /* 非 JSON 错误页：保留状态码即可 */
      }
      throw new SdkError('artifact ' + relPath + ' -> ' + r.status, { status: r.status, code: (body && body.error) || 'http_' + r.status, body });
    }
    const type = String((r.headers && r.headers['content-type']) || '');
    if (/^text\//.test(type) || /json|javascript|xml/.test(type)) {
      return { text: r.body.toString('utf8'), contentType: type, bytes: r.body.length };
    }
    return { buffer: r.body, contentType: type, bytes: r.body.length };
  }

  pullArtifacts(id, { force = false } = {}) {
    return this.request('POST', '/api/plan/' + encodeURIComponent(id) + '/pull', { body: { force } });
  }

  nodeInfo() {
    return this.request('GET', '/api/node');
  }

  /**
   * 订阅控制台事件流。
   *
   * 返回 { done, close }：done 在流断开时 resolve（带原因），调用方据此重连。
   * 注意事件是**提示**不是状态源（见 ARCHITECTURE 1.45）——收到事件后该做的是
   * 重新调 plan(id) 拿权威状态。
   */
  subscribe(onEvent, { since = 0, onOpen, onError, signal } = {}) {
    const url = this.apiUrl('/api/stream?since=' + encodeURIComponent(since));
    const h = openEventStream(url, {
      onEvent: (ev) => {
        try {
          onEvent(ev);
        } catch {
          /* 回调自己的错误不该打断订阅 */
        }
      },
      onOpen,
      onError,
    });
    const onAbort = () => h.close();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const done = h.done.then((reason) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      return reason;
    });
    return { done, close: () => h.close() };
  }

  // ── 节点：任务 ───────────────────────────────────────────
  health() {
    return this.node.health();
  }

  /** 直接给节点抛一个任务（不经过计划）。agent 想「跑一次命令」用这个。 */
  submitTask(task) {
    return this.node.submitTask(task);
  }

  task(taskId) {
    return this.node.getTask(taskId);
  }

  result(taskId) {
    return this.node.getResult(taskId);
  }

  cancelTask(taskId) {
    return this.node.cancelTask(taskId);
  }

  taskLogs(taskId, limit = 200) {
    return this.node.getLogs(taskId, limit);
  }

  /** 等节点任务到达终态，返回 { status, task, result }。 */
  async waitTask(taskId, { timeoutMs = DEFAULTS.waitMs, pollMs = DEFAULTS.pollMs, signal } = {}) {
    const t0 = Date.now();
    let last = null;
    for (;;) {
      if (signal && signal.aborted) throw new SdkError('aborted while waiting for ' + taskId, { code: 'aborted' });
      last = await this.task(taskId);
      const st = last && last.status;
      if (['completed', 'failed', 'cancelled', 'orphaned'].includes(st)) {
        return { status: st, task: last, result: await this.result(taskId) };
      }
      if (Date.now() - t0 >= timeoutMs) {
        throw new SdkError('timed out after ' + timeoutMs + 'ms waiting for task ' + taskId + ' (status ' + (st || '?') + ')', { code: 'timeout', body: last });
      }
      await sleep(pollMs, signal);
    }
  }

  // ── L0：写计划 ───────────────────────────────────────────
  /**
   * 校验一份计划（不落盘）。
   *
   * 用的是协议层那一份 schema（core/protocol.mjs → validatePlan），不是第二份拷贝：
   * 拷贝的那份迟早和 L2 分叉，然后「SDK 放行、编排器拒收」。
   */
  async validate(doc) {
    // 协议层是异步 load 的（它要 import semantic.mjs）；加载不到时 validatePlan 会降级成
    // 结构性检查，并在结果里带 degraded: true —— 不假装「校验通过」。
    const proto = await loadProtocol(PROTOCOL_DIR);
    // 与编排器、控制台、ap 同一份判断（core/plan.mjs 的 checkPlanDoc）：
    // 协议 strict 先过，内部 id 后补，图校验最后 —— 自己拼一遍就会「SDK 放行、编排器拒收」。
    const res = checkPlanDoc(JSON.parse(JSON.stringify(doc)), { parse: proto.ok ? proto.mod : null });
    if (!res.ok) return { ok: false, errors: res.errors, warnings: res.warnings };
    return { ok: true, errors: [], warnings: res.warnings, plan: res.plan, degraded: !!res.degraded };
  }

  /**
   * 把计划写进 plans 目录（控制台按文件名发现它）。
   *
   * 只写 L0 的输入文件；不碰台账、不触发运行 —— 运行是另一个动作，
   * 混在一起就会出现「提交了但没跑」和「跑了但不是这份」两种都难查的情况。
   */
  async writePlan(doc, { dir = this.plansDir, overwrite = false, fileName } = {}) {
    const res = await this.validate(doc);
    if (!res.ok) {
      const first = res.errors[0];
      throw new SdkError('invalid plan: ' + (first ? first.path + ' ' + first.message : 'unknown'), { code: 'invalid_plan', body: res.errors });
    }
    const id = planIdOf(res.plan, fileName || 'plan.json');
    const file = path.join(dir, fileName || id + '.json');
    if (fs.existsSync(file) && !overwrite) {
      throw new SdkError('plan file already exists: ' + file + ' (pass { overwrite: true })', { code: 'exists' });
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(res.plan, null, 2) + '\n');
    return { id, file, plan: res.plan };
  }
}

/** 读一个计划文件（用于「改一份已有计划」这类操作）。 */
export function loadPlanFile(file) {
  return readPlan(file);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new SdkError('aborted', { code: 'aborted' }));
    const t = setTimeout(finish, ms);
    function finish() {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(t);
      reject(new SdkError('aborted', { code: 'aborted' }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}
