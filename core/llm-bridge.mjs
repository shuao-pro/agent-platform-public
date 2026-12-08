/**
 * LLM 协议桥 —— 两端共用。
 *
 * DSH 的 llm-deepseek 适配器说的是 Anthropic Messages 协议（POST /v1/messages），
 * 而 DeepSeek 的账号 token 不能当 Bearer key 用，只认 x-dsh-auth-token 头。
 * 这座桥从本机凭据库读出 token、注入该头、原样转发路径，让 DSH 的 profile
 * 只需把 baseURL 指向 127.0.0.1:8899/anthropic。
 *
 * 为什么必须存在：acp/headless profile 里账号 provider 解析不出 token，
 * 会直接 ACCOUNT_SIGN_IN_REQUIRED；节点上又没有 web profile 的登录上下文。
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { home, int, str } from './config.mjs';

const SKIP_REQ = new Set(['authorization', 'host', 'content-length', 'x-dsh-auth-token', 'connection']);
const SKIP_RES = new Set(['transfer-encoding', 'connection', 'content-length']);

export function readAccountToken(credPath) {
  const text = fs.readFileSync(credPath, 'utf8');
  const m = text.match(/token:\s*(\S+)/);
  if (!m) throw new Error('no account token in ' + credPath);
  return m[1];
}

/** 启动桥；返回 { server, port, tokenLoaded, cred }。带 token 的请求才转发。 */
export function startLlmBridge({ log, port, host, upstream, cred } = {}) {
  const cfg = {
    port: port || int('DSH_LLM_PORT', 8899),
    host: host || str('DSH_LLM_BIND', '127.0.0.1'),
    upstream: upstream || str('DSH_LLM_UPSTREAM', 'api.deepseek.com'),
    cred: cred || str('DSH_CREDENTIALS', home('.dsh', '.credentials.yaml')),
  };
  const TOKEN = readAccountToken(cfg.cred);
  if (log) log.info('credentials loaded', { cred: cfg.cred, token_chars: TOKEN.length });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!SKIP_REQ.has(k.toLowerCase())) headers[k] = v;
      }
      headers['x-dsh-auth-token'] = TOKEN;
      headers['content-length'] = String(body.length);
      if (!headers['content-type']) headers['content-type'] = 'application/json';

      const up = https.request(
        { host: cfg.upstream, port: 443, path: req.url, method: req.method, headers },
        (upRes) => {
          const outHeaders = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            if (!SKIP_RES.has(k.toLowerCase())) outHeaders[k] = v;
          }
          res.writeHead(upRes.statusCode || 502, outHeaders);
          upRes.pipe(res);
        },
      );
      up.on('error', (err) => {
        if (log) log.error('upstream failed', { detail: String((err && err.message) || err) });
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bridge upstream failed: ' + ((err && err.message) || err) } }));
      });
      up.end(body);
    });
  });

  server.keepAliveTimeout = 65000;
  server.listen(cfg.port, cfg.host, () => {
    if (log) log.info('listening', { host: cfg.host, port: cfg.port, upstream: cfg.upstream });
  });
  return { server, port: cfg.port, host: cfg.host, upstream: cfg.upstream, cred: cfg.cred };
}
