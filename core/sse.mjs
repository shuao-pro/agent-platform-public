/**
 * SSE（Server-Sent Events）—— 服务端与客户端放在同一个文件里。
 *
 * 为什么要放一起：SSE 的坑几乎全在「两端对帧格式的理解不一致」——服务端
 * 只在 data 后加了单换行、客户端按 \n\n 切块，就永远收不到事件，而且看起来
 * 像「连上了但没消息」。同一份 frame() 同时被写和读使用，这种不一致不可能发生。
 *
 * 为什么用它而不是 WebSocket：事件是**单向**的（节点 → 控制面），而且必须能
 * 穿过 tailscale serve / 反向代理。SSE 就是普通 HTTP 响应，天然过代理；
 * WebSocket 需要代理支持 Upgrade，多一个失败点。控制面到节点的下行仍然是
 * 普通 POST —— 双向能力本来就不需要。
 */

import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { clientTls, attachPinCheck, pinnedAgent } from './tls.mjs';

const IDLE_TIMEOUT_MS = 45000;
const HEARTBEAT_MS = 15000;
const MAX_BUFFERED = 4 * 1024 * 1024;

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  // no-transform 很关键：某些代理会压缩或改写流，压缩后 chunk 边界变了，
  // 客户端就可能把两个事件粘在一起。
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  // nginx / tailscale serve 看到这个头就不缓冲；没有它事件会攒在代理里。
  'X-Accel-Buffering': 'no',
};

/** 一个事件编成一帧。字段名用 SSE 规范里的 id/event/data。 */
export function frame(ev) {
  let out = '';
  if (ev.id !== undefined && ev.id !== null) out += 'id: ' + ev.id + '\n';
  const name = ev.event || ev.type;
  if (name) out += 'event: ' + name + '\n';
  const data = typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data === undefined ? null : ev.data);
  // data 里的换行必须拆成多个 data: 行，否则客户端切块时会把它当成帧结束。
  for (const line of String(data).split('\n')) out += 'data: ' + line + '\n';
  return out + '\n';
}

/** 解析一个已经切好的帧（不含结尾空行）。返回 null 表示这帧没有 data（纯注释）。 */
export function parseFrame(block) {
  let id;
  let event;
  const data = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue; // 心跳注释
    const idx = rawLine.indexOf(':');
    const field = idx === -1 ? rawLine : rawLine.slice(0, idx);
    let value = idx === -1 ? '' : rawLine.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (!data.length) return null;
  const text = data.join('\n');
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text; // 允许非 JSON 的纯文本事件
  }
  return { id, event, data: payload };
}

/**
 * 在一个请求上打开事件流。返回 { write, comment, close, done }。
 *
 * 三个必须做的事，少一个流都会莫名断开：
 *   1. flushHeaders —— 不冲掉 headers，客户端要等到第一条数据才认为连上了
 *   2. 关闭 socket 超时 —— 否则空闲连接会被 socket timeout 掐掉
 *   3. 监听 close 清理 —— 客户端断开后不清理，订阅者会越积越多
 */
export function startStream(ctx, { heartbeatMs = HEARTBEAT_MS, headers = {} } = {}) {
  const { res, req } = ctx;
  ctx.sent = true; // 交给我们自己写，别让框架再补一个 204

  res.writeHead(200, Object.assign({}, SSE_HEADERS, headers));
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  if (req && req.socket) req.socket.setTimeout(0);
  if (typeof res.setTimeout === 'function') res.setTimeout(0);

  let closed = false;
  const cleanups = [];
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    while (cleanups.length) {
      try {
        cleanups.pop()();
      } catch {
        /* 清理失败不该影响别的清理 */
      }
    }
    try {
      res.end();
    } catch {
      /* 已经断了 */
    }
  };

  res.on('close', close);
  res.on('error', close);

  const write = (text) => {
    if (closed) return false;
    // 客户端读得太慢就一直攒内存，攒到 4MB 说明它已经不在了，直接断开。
    if (res.writableLength > MAX_BUFFERED) {
      close();
      return false;
    }
    try {
      res.write(text);
      return true;
    } catch {
      close();
      return false;
    }
  };

  const timer = setInterval(() => write(': hb\n\n'), heartbeatMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    write,
    event: (ev) => write(frame(ev)),
    comment: (text) => write(': ' + String(text).replace(/\r?\n/g, ' ') + '\n\n'),
    onClose: (fn) => cleanups.push(fn),
    close,
    get closed() {
      return closed;
    },
  };
}

/**
 * 回放 + 订阅，一个连接里做两件事。
 *
 * 顺序不能反：**先订阅再读历史**。反过来的话，读完历史与开始订阅之间产生的事件
 * 会永久丢失——而且只在并发时才丢，是最难查的那类 bug。先订阅让这段窗口里的
 * 事件进入队列，回放完再按 seq 去重排空。
 */
export async function sseStream(ctx, { since = 0, replay, subscribe, heartbeatMs, hello, headers } = {}) {
  const stream = startStream(ctx, { heartbeatMs, headers });
  if (stream.closed) return;

  let lastSeq = Number(since) || 0;
  let ready = false;
  const buffered = [];

  const send = (ev) => {
    const seq = Number(ev.seq);
    if (Number.isFinite(seq)) {
      if (seq <= lastSeq) return; // 回放与实时队列的重叠部分
      lastSeq = seq;
    }
    stream.event({ id: ev.seq, event: ev.type || 'message', data: ev });
  };

  // 1) 先订阅
  const unsubscribe = subscribe((ev) => {
    if (!ready) {
      buffered.push(ev);
      return;
    }
    send(ev);
  });
  stream.onClose(unsubscribe);

  if (hello) stream.event({ event: 'stream.open', data: hello });

  // 2) 再回放历史
  let rows = [];
  try {
    rows = (await replay(lastSeq)) || [];
  } catch (err) {
    stream.event({ event: 'stream.error', data: { phase: 'replay', detail: String((err && err.message) || err) } });
  }
  if (stream.closed) return;
  for (const ev of rows) send(ev);

  // 3) 排空订阅期间攒下的事件
  ready = true;
  for (const ev of buffered) send(ev);
  buffered.length = 0;

  stream.comment('live');
  // 流活到客户端断开为止；这里返回后框架不会再写任何东西（ctx.sent 已置位）。
  await new Promise((resolve) => stream.onClose(resolve));
}

/**
 * 客户端：连上一个事件流。
 *
 * 用 node:http 而不是全局 fetch —— 与 core/http.mjs 的取向一致：Windows 上
 * fetch 的 keep-alive 连接会让进程退出时撞 libuv 断言，脚本化使用很吵。
 *
 * 空闲超时会主动判死：服务端每 15s 发一次心跳注释，45s 什么都没收到就认为
 * 这条流已经废了（NAT 超时、代理断连都不会发 FIN，不主动判就会看起来「连着」）。
 */
export function openEventStream(url, { headers = {}, onEvent, onOpen, onError, tls = null, pin = '', heartbeatMs = HEARTBEAT_MS, idleTimeoutMs = IDLE_TIMEOUT_MS } = {}) {
  const u = new URL(url);
  const isTls = u.protocol === 'https:';

  let closed = false;
  let timer = null;
  let req = null;
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));

  const finish = (reason) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try {
      if (req) req.destroy();
    } catch {
      /* 已经断了 */
    }
    if (reason && onError) {
      try {
        onError(reason);
      } catch {
        /* 回调自己的错误不该吞掉关闭流程 */
      }
    }
    resolveDone(reason || null);
  };

  const armIdle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => finish({ error: 'stream_idle_timeout', idleMs: idleTimeoutMs }), idleTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  };

  const start = async () => {
    const client = isTls ? https : http;
    /**
     * TLS 参数与 core/http.mjs 走同一个入口（core/tls.mjs）。
     * 事件流是最容易漏掉的一条通道：主请求都上了 https，流还在明文，
     * 表现就是「看起来能用，但每 15 秒的心跳在裸奔」。
     */
    const reqOpts = {
      host: u.hostname,
      port: u.port || (isTls ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: Object.assign({ Accept: 'text/event-stream', 'Cache-Control': 'no-cache' }, headers),
    };
    if (isTls) {
      try {
        const o = clientTls(u, tls || {});
        if (o) {
          if (o.ca) reqOpts.ca = o.ca;
          if (o.cert) reqOpts.cert = o.cert;
          if (o.key) reqOpts.key = o.key;
          if (o.rejectUnauthorized !== undefined) reqOpts.rejectUnauthorized = o.rejectUnauthorized;
        }
      } catch (e) {
        finish({ error: e.code || 'tls_config_invalid', detail: e.message });
        return;
      }
    }
    // 钉了指纹就必须关掉 TLS 会话复用（见 core/tls.mjs 的 pinnedAgent）。
    if (pin && isTls) reqOpts.agent = pinnedAgent();
    req = client.request(
      reqOpts,
      (res) => {
        if (res.statusCode !== 200) {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => finish({ error: 'stream_http_' + res.statusCode, detail: body.slice(0, 300) }));
          return;
        }
        res.setTimeout(0);
        if (typeof res.socket?.setNoDelay === 'function') res.socket.setNoDelay(true);
        if (onOpen) {
          try {
            onOpen({ status: res.statusCode });
          } catch {
            /* 同上 */
          }
        }
        armIdle();

        let buf = '';
        const decoder = new StringDecoder('utf8');
        res.on('data', (chunk) => {
          armIdle();
          buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
          // 帧以空行结束；\r\n\r\n 也要认（有的代理会改写换行）。
          let sep;
          while ((sep = buf.search(/\r?\n\r?\n/)) !== -1) {
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + buf.slice(sep).match(/^\r?\n\r?\n/)[0].length);
            const ev = parseFrame(block);
            if (ev && onEvent) {
              try {
                onEvent(ev);
              } catch (err) {
                finish({ error: 'on_event_threw', detail: String((err && err.message) || err) });
                return;
              }
            }
          }
        });
        res.on('end', () => finish({ error: 'stream_ended' }));
        res.on('error', (e) => finish({ error: e.code || e.message }));
      },
    );
    // 指纹校验：这条流以前只把 pin 收下却从不校验，等于心跳在裸奔。
    attachPinCheck(req, pin, (bad) => finish({ error: bad }));
    req.on('error', (e) => finish({ error: e.code || e.message }));
    req.end();
  };

  const ready = start().catch((e) => finish({ error: String((e && e.message) || e) }));

  return {
    ready,
    done,
    close: () => finish(null),
    get closed() {
      return closed;
    },
  };
}
