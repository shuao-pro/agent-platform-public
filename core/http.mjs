/**
 * 极简 JSON HTTP 服务端 + 客户端。
 *
 * 只解决四个反复踩过的坑：
 *   1. Content-Length 一定显式写（不写会让对端按 chunked 读，Python/旧客户端读不到 body）
 *   2. 每条连接开 TCP_NODELAY（否则 Nagle + delayed-ACK 每个请求白吃 ~40ms）
 *   3. body 读取按时长/大小封顶
 *   4. 处理函数抛错统一转成 JSON 错误，不让连接悬着
 */

import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { clientTls, checkPin, fingerprintOfRaw } from './tls.mjs';

const DEFAULT_MAX_BODY = 4 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, payload) {
    super(typeof payload === 'string' ? payload : JSON.stringify(payload));
    this.status = status;
    this.payload = typeof payload === 'string' ? { error: payload } : payload;
  }
}

function readAll(stream, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, { error: 'body_too_large', limit }));
        stream.destroy();
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/**
 * 启动一个 JSON 服务。
 * handler(ctx) 里用 await ctx.json() 取 body，用 ctx.send(status, obj) 或抛 HttpError 返回。
 * 返回 { server, port, close() }。
 */
export function serve({ host = '127.0.0.1', port = 0, name = 'server', log, maxBody = DEFAULT_MAX_BODY, tls = null }, handler) {
  const secure = Boolean(tls && tls.enabled);
  /**
   * 同一份处理函数同时服务 http 与 https：TLS 只改变谁来解密，不改变路由。
   * 这样「节点只跑 HTTPS」不会变成两套代码路径。
   */
  const listener = (req, res) => {
    if (req.socket) req.socket.setNoDelay(true);

    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    const ctx = {
      req,
      res,
      method: req.method,
      path: url.pathname,
      query: url.searchParams,
      ip: (req.socket && req.socket.remoteAddress) || '?',
      secure,
      /** 双向认证时对端证书的指纹；没开 mTLS 或客户端没给证书时是 null。 */
      peerFingerprint: () => {
        const sock = req.socket;
        if (!sock || typeof sock.getPeerCertificate !== 'function') return null;
        const cert = sock.getPeerCertificate();
        if (!cert || !cert.raw) return null;
        try {
          return fingerprintOfRaw(cert.raw);
        } catch {
          return null;
        }
      },
      sent: false,
      json: async () => {
        const buf = await readAll(req, maxBody);
        if (!buf.length) return {};
        try {
          return JSON.parse(buf.toString('utf8'));
        } catch {
          throw new HttpError(400, { error: 'bad_json' });
        }
      },
      text: async () => (await readAll(req, maxBody)).toString('utf8'),
      /**
       * 原样写字节：静态文件、文本、二进制都用它。
       * 为什么单独给一个入口：send() 恒发 JSON，拿它发 .js 会把前端源码
       * 包成 JSON 字符串（Content-Type 也不对），浏览器直接拒执行。
       */
      bytes: (status, body, headers) => {
        if (ctx.sent) return;
        ctx.sent = true;
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body === undefined ? '' : body), 'utf8');
        const h = Object.assign({ 'Content-Length': String(buf.length) }, headers || {});
        try {
          res.writeHead(status, h);
          res.end(buf);
        } catch {
          /* 客户端可能已经断开 */
        }
      },
      send: (status, payload, headers) => {
        const body = Buffer.from(JSON.stringify(payload === undefined ? null : payload), 'utf8');
        ctx.bytes(status, body, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
      },
    };

    Promise.resolve()
      .then(() => handler(ctx))
      .then(() => {
        if (!ctx.sent) ctx.send(204, {});
      })
      .catch((err) => {
        const status = err instanceof HttpError ? err.status : 500;
        const payload = err instanceof HttpError ? err.payload : { error: 'internal', detail: String((err && err.message) || err) };
        if (status >= 500 && log) log.error('handler failed', { method: ctx.method, path: ctx.path, detail: payload.detail });
        ctx.send(status, payload);
      });
  };

  const server = secure
    ? https.createServer({
        key: tls.key,
        cert: tls.cert,
        ca: tls.ca,
        requestCert: tls.requestCert,
        rejectUnauthorized: tls.rejectUnauthorized,
        minVersion: tls.minVersion || 'TLSv1.2',
      }, listener)
    : http.createServer(listener);

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address();
      if (log) log.info('listening', { name, host, port: actual.port, tls: secure ? 'https' : 'http' });
      resolve({
        server,
        port: actual.port,
        protocol: secure ? 'https' : 'http',
        tls: secure,
        /**
         * 关服务。
         * 为什么要主动掐连接：keep-alive 与 SSE 都是长连接，server.close()
         * 只停止 accept，要等这些连接自己断才 resolve —— 实测能挂满 65s
         * keepAliveTimeout。进程退出前等人 65 秒，表现就是「Ctrl+C 没反应」。
         */
        close: () => new Promise((r) => {
          server.close(() => r());
          if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
          const t = setTimeout(() => {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          }, 250);
          if (t.unref) t.unref();
        }),
      });
    });
  });
}

/**
 * 发一个原始请求，拿回字节。超时/连接错误不会抛，统一返回 { status: 0, error }。
 *
 * 为什么是「字节」而不是「文本」：产物里可能有二进制（图片、压缩包），
 * 用 StringDecoder 转过一道就再也还原不回去。JSON 只是它的一层包装（见 fetchJson）。
 */
export async function fetchBytes(url, opts = {}) {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const mod = isHttps ? https : http;
  const timeoutMs = opts.timeoutMs || 15000;
  /**
   * TLS 参数从 core/tls.mjs 一处取：CA、客户端证书、要不要跳过校验。
   * 拿不到（用户写了不存在的 CA 路径）就当成请求失败返回，让上层把
   * tls_config_invalid 原样打给用户 —— 不要在这里抛，调用方全都按返回值处理。
   */
  let tlsOpts = null;
  try {
    tlsOpts = isHttps ? clientTls(u, opts.tls || {}) : null;
  } catch (e) {
    return { status: 0, headers: null, body: Buffer.alloc(0), error: e.code || 'tls_config_invalid', detail: e.message };
  }
  const pin = isHttps ? opts.pin || '' : '';
  const headers = Object.assign({}, opts.headers || {});
  let body = null;
  if (opts.body !== undefined && opts.body !== null) {
    body = Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), 'utf8');
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    headers['Content-Length'] = String(body.length);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const reqOpts = { host: u.hostname, port: u.port || (isHttps ? 443 : 80), path: u.pathname + u.search, method: opts.method || 'GET', headers, timeout: timeoutMs };
    if (tlsOpts) {
      if (tlsOpts.ca) reqOpts.ca = tlsOpts.ca;
      if (tlsOpts.cert) reqOpts.cert = tlsOpts.cert;
      if (tlsOpts.key) reqOpts.key = tlsOpts.key;
      if (tlsOpts.rejectUnauthorized !== undefined) reqOpts.rejectUnauthorized = tlsOpts.rejectUnauthorized;
    }
    const req = mod.request(
      reqOpts,
      (res) => {
        const chunks = [];
        let size = 0;
        const limit = opts.maxBytes || 0;
        res.on('data', (c) => {
          size += c.length;
          if (limit && size > limit) {
            // 读到上限就断：SDK 读产物时不该因为一个 2GB 文件把进程撑死。
            res.destroy();
            finish({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error: 'too_large' });
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => finish({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error: null }));
        res.on('error', (e) => finish({ status: 0, headers: null, body: Buffer.alloc(0), error: e.code || e.message }));
      },
    );
    /**
     * 指纹校验。放在握手完成那一刻而不是收到响应之后：证书不对就别再收数据了。
     * 已经复用过的 socket 是 encrypted 的，直接查；新 socket 等 secureConnect。
     */
    req.on('socket', (sock) => {
      if (!pin || !sock) return;
      const verify = () => {
        // 链校验没过的连接不查指纹：先报 cert_untrusted，再谈钉没钉对。
        // 反过来的话「只配了 pin 没配 CA」会报成 cert_missing，误导性极强。
        if (sock.authorized === false) return;
        const bad = checkPin(sock, pin);
        if (bad) {
          req.destroy();
          finish({ status: 0, headers: null, body: Buffer.alloc(0), error: bad });
        }
      };
      if (sock.encrypted) verify();
      else sock.once('secureConnect', verify);
    });
    req.on('timeout', () => {
      req.destroy();
      finish({ status: 0, headers: null, body: Buffer.alloc(0), error: 'timeout' });
    });
    req.on('error', (e) => {
      /**
       * 证书类错误单独给码：UNABLE_TO_VERIFY_LEAF_SIGNATURE 之类的原始码
       * 对使用者没有信息量，而「服务端没给 CA」和「网络不通」要分开处理。
       */
      const code = e.code || e.message;
      const friendly = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME|EPROTO/i.test(String(code)) ? 'cert_untrusted' : code;
      finish({ status: 0, headers: null, body: Buffer.alloc(0), error: friendly, detail: code });
    });
    if (body) req.write(body);
    req.end();
  });
}

/** 发一个 JSON 请求；超时/连接错误不会抛，统一返回 { status: 0, error }。 */
export async function fetchJson(url, opts = {}) {
  const r = await fetchBytes(url, Object.assign({}, opts, {
    headers: Object.assign({ Accept: 'application/json' }, opts.headers || {}),
  }));
  if (r.error) return { status: 0, json: null, text: '', error: r.error };
  // 只要 body 是字节，解码就得显式做一次：StringDecoder 会处理跨 chunk 的半个 UTF-8 字符。
  const dec = new StringDecoder('utf8');
  const text = dec.write(r.body) + dec.end();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 保留 text 供调用方判断 */
  }
  return { status: r.status, json, text };
}
