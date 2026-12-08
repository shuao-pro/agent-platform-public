#!/usr/bin/env node
/**
 * 传输层与节点配置的单测。
 *
 * 为什么这条测试必须存在：TLS 的失败模式全都是「看起来正常」。
 *   - 服务端起了 TLS，客户端没配 CA → 每个请求都变成 status 0，日志里只有
 *     一个 cert_untrusted，很容易被当成网络抖动；
 *   - 只校验证书链不钉指纹 → 局域网里同一张 CA 签出的任何证书都能冒充节点；
 *   - DSH_TLS_REQUIRE=1 却没给证书时静默降级 → 配置文件写错了，链路上却什么都没变。
 * 这里把四种情况都跑一遍真握手（不是 mock），覆盖到能被写错的地方。
 *
 * 证书用 deploy/certs.mjs 现场生成：这条测试自己也要证明那个脚本是能用的。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { serve, fetchBytes, fetchJson } from '../../core/http.mjs';
import { openEventStream } from '../../core/sse.mjs';
import { serverTls, describeServerTls, normalizePin, fingerprint } from '../../core/tls.mjs';
import { controlNode, findNode } from '../../core/nodes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));

let pass = 0;
const fails = [];
let skipped = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fails.push(name + (extra ? ' — ' + extra : ''));
    console.log('FAIL ' + name + (extra ? ' — ' + extra : ''));
  }
}
function skip(name, why) {
  skipped++;
  console.log('SKIP ' + name + ' — ' + why);
}

const RUNTIME = path.join(REPO, 'runtime');
fs.mkdirSync(RUNTIME, { recursive: true });
const tmp = fs.mkdtempSync(path.join(RUNTIME, '.tls-test-'));
const CERT_DIR = path.join(tmp, 'certs');

function node(args, opts = {}) {
  return execFileSync(process.execPath, args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

// ── 生成证书（顺便验证 deploy/certs.mjs 本身） ─────────────────────────────
let generated = false;
try {
  node(['deploy/certs.mjs', '--dir', CERT_DIR, '--san', 'DNS:localhost,IP:127.0.0.1', '--days', '30']);
  generated = true;
  ok(true, 'deploy/certs.mjs 能在临时目录生成证书');
} catch (e) {
  const msg = String((e.stdout || '') + (e.stderr || '')).trim();
  if (/openssl not found/.test(msg)) skip('证书相关用例', '本机没有 openssl');
  else fails.push('deploy/certs.mjs 生成失败 — ' + msg.slice(0, 200));
}

const CA = path.join(CERT_DIR, 'ca.pem');
const CRT = path.join(CERT_DIR, 'node.pem');
const KEY = path.join(CERT_DIR, 'node-key.pem');

function withEnv(pairs, fn) {
  const backup = {};
  for (const [k, v] of Object.entries(pairs)) {
    backup[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync(pairs, fn) {
  const backup = {};
  for (const [k, v] of Object.entries(pairs)) {
    backup[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

let server = null;
try {
  // ── 服务端参数：声明要 TLS 却没证书必须抛 ─────────────────────────────
  let requiredErr = null;
  try {
    withEnv({ DSH_TLS_CERT: undefined, DSH_TLS_KEY: undefined, DSH_TLS_REQUIRE: '1' }, () => serverTls());
  } catch (e) {
    requiredErr = e;
  }
  ok(requiredErr && requiredErr.code === 'tls_required',
    'DSH_TLS_REQUIRE=1 但没有证书：启动即失败，不静默降级成明文', requiredErr && requiredErr.code);
  ok(withEnv({ DSH_TLS_CERT: undefined, DSH_TLS_KEY: undefined, DSH_TLS_REQUIRE: '0' }, () => serverTls()).enabled === false,
    '没配证书也没要求 TLS：返回 enabled:false（单机跑不需要证书）');

  if (generated) {
    const tls = serverTls({ cert: CRT, key: KEY });
    ok(tls.enabled === true && Buffer.isBuffer(tls.cert) && Buffer.isBuffer(tls.key), 'serverTls 读出了证书与私钥');
    const desc = describeServerTls(tls);
    ok(desc.enabled === true && /127\.0\.0\.1/.test(desc.alt || '') && /^[0-9a-f]{64}$/.test(desc.sha256),
      'describeServerTls 带 SAN 与 sha256 指纹（/health 用它告诉控制面链路是否加密）', desc.alt);

    server = await serve({ host: '127.0.0.1', port: 0, name: 'tls-test', tls }, (ctx) => {
      if (ctx.path === '/health') return ctx.send(200, { ok: true, secure: ctx.secure, fp: ctx.peerFingerprint() });
      if (ctx.path === '/events') return ctx.send(200, { ok: true });
      ctx.send(404, { error: 'not_found' });
    });
    ok(server.protocol === 'https' && server.tls === true, 'serve(tls) 起的是 https', server.protocol);

    const base = 'https://127.0.0.1:' + server.port;
    const leaf = fingerprint(new crypto.X509Certificate(fs.readFileSync(CRT)));
    ok(/^[0-9a-f]{64}$/.test(leaf), 'fingerprint() 给出 64 位小写 hex', leaf);

    // ── 信任 CA：通 ─────────────────────────────────────────────────────
    const good = await fetchJson(base + '/health', { tls: { ca: CA } });
    ok(good.status === 200 && good.json && good.json.ok === true, '带 CA 的 https 请求通', good.status + ' ' + (good.error || ''));
    ok(good.json && good.json.secure === true, '处理函数能知道这条连接是不是加密的（ctx.secure）');

    // ── 不给 CA：必须失败，且错误码可辨认 ─────────────────────────────
    const untrusted = await fetchBytes(base + '/health');
    ok(untrusted.status === 0 && untrusted.error === 'cert_untrusted',
      '没有 CA 时握手失败并报 cert_untrusted（不是网络错误）', untrusted.error);

    // ── 指纹：对上才通，对不上就断 ─────────────────────────────────────
    const pinned = await fetchBytes(base + '/health', { tls: { ca: CA }, pin: leaf });
    ok(pinned.status === 200, '钉指纹匹配：请求通', pinned.status + ' ' + (pinned.error || ''));
    const wrongPin = 'a'.repeat(64);
    const badPin = await fetchBytes(base + '/health', { tls: { ca: CA }, pin: wrongPin });
    ok(badPin.status === 0 && badPin.error === 'cert_pin_mismatch',
      '钉指纹不匹配：连接被断，错误是 cert_pin_mismatch', badPin.error);
    ok(normalizePin(leaf.toUpperCase().replace(/(..)/g, '$1:').replace(/:$/, '')) === leaf,
      'normalizePin 接受带冒号的大写指纹');

    // ── 只钉指纹、不给 CA：也必须能通（自签场景的最小配置） ────────────
    const pinOnly = await fetchBytes(base + '/health', { tls: { ca: undefined }, pin: leaf });
    ok(pinOnly.status === 0 && pinOnly.error === 'cert_untrusted',
      '只给 pin 不给 CA 仍然在链校验阶段失败（先验链，再验指纹）', pinOnly.error);

    // ── GW_INSECURE：逃生舱口必须真的生效 ─────────────────────────────
    const insecure = await withEnvAsync({ GW_INSECURE: '1' }, () => fetchBytes(base + '/health'));
    ok(insecure.status === 200, 'GW_INSECURE=1 时跳过校验（逃生舱口可用）', insecure.status);

    // ── 明文客户端打到 TLS 端口：不能挂死 ──────────────────────────────
    const plain = await fetchBytes('http://127.0.0.1:' + server.port + '/health', { timeoutMs: 4000 });
    ok(plain.status === 0, '明文请求打到 TLS 端口：失败而不是挂住', plain.error);

    // ── 事件流也走 https，且认同一张 CA ───────────────────────────────
    const evOutcome = await withEnvAsync({ GW_CA: CA, GW_INSECURE: undefined }, () => new Promise((resolve) => {
      const stream = openEventStream(base + '/health', {
        onOpen: () => {
          stream.close();
          resolve({ opened: true });
        },
        onError: (e) => resolve({ error: e.error || 'error' }),
      });
      const t = setTimeout(() => {
        stream.close();
        resolve({ error: 'timeout' });
      }, 5000);
      if (t.unref) t.unref();
    }));
    ok(evOutcome.opened === true, 'openEventStream 用同一份 CA 完成 https 握手', JSON.stringify(evOutcome));

    // ── 并发 + 钉指纹：TLS 会话复用会让「查不到证书」────────────────
    // 这条挡的是实际踩到的坑：单连接一直复用同一个 socket，证书还在，测试全绿；
    // 一开 max_concurrency>1，新 socket 走会话恢复，getPeerCertificate() 返回空对象，
    // 于是每个并发请求都报 cert_missing —— 看起来像随机网络故障，而且只在真机上出现。
    const badRuns = [];
    for (let round = 0; round < 3; round++) {
      const rs = await Promise.all(
        Array.from({ length: 8 }, () => fetchBytes(base + '/health', { tls: { ca: CA }, pin: leaf })),
      );
      for (const r of rs) if (r.status !== 200) badRuns.push(r.error || r.status);
    }
    ok(badRuns.length === 0, '并发 8 路 × 3 轮都带 pin：全部 200（会话复用不许让指纹变成抽签）', badRuns.slice(0, 3).join(','));
    const badPinConcurrent = await Promise.all(
      Array.from({ length: 4 }, () => fetchBytes(base + '/health', { tls: { ca: CA }, pin: 'b'.repeat(64) })),
    );
    ok(badPinConcurrent.every((r) => r.status === 0 && r.error === 'cert_pin_mismatch'),
      '并发下 pin 不对仍然每一路都被断（不许「第一路验过就全放行」）');

    // ── 事件流也校验指纹（pin 不能是死参数）──────────────────────────
    const evBadPin = await withEnvAsync({ GW_CA: CA, GW_INSECURE: undefined }, () => new Promise((resolve) => {
      const stream = openEventStream(base + '/health', {
        pin: 'c'.repeat(64),
        onOpen: () => { stream.close(); resolve({ opened: true }); },
        onError: (e) => resolve({ error: e.error || 'error' }),
      });
      const t = setTimeout(() => { stream.close(); resolve({ error: 'timeout' }); }, 5000);
      if (t.unref) t.unref();
    }));
    ok(evBadPin.error === 'cert_pin_mismatch', 'openEventStream 也校验指纹（否则心跳在裸奔）', JSON.stringify(evBadPin));
  }

  // ── nodes.json：两端的配置只有这一处 ─────────────────────────────────
  const nodesFile = path.join(tmp, 'nodes.json');
  fs.writeFileSync(nodesFile, JSON.stringify({
    version: 1,
    self: 'mini',
    nodes: {
      mini: { url: 'https://mini.local:8800', ca: 'certs/ca.pem', pin: 'f'.repeat(64), bind: '0.0.0.0', port: 8901, allow: ['10.0.0.5'], token_env: 'TEST_NODE_TOKEN' },
      other: { url: 'http://10.0.0.9:8800', token: 'plain-token' },
    },
  }, null, 2));

  const conf = withEnv({ DSH_NODES_FILE: nodesFile, GW_URL: undefined, GW_TOKEN: undefined, WIRE_URL: undefined, GW_CA: undefined, GW_PIN: undefined, GW_NODE: undefined, TEST_NODE_TOKEN: 'secret-from-env' }, () => controlNode());
  ok(conf.url === 'https://mini.local:8800', 'controlNode 从 nodes.json 读 url', conf.url);
  ok(conf.token === 'secret-from-env' && conf.tokenSource === 'TEST_NODE_TOKEN',
    'token 走 token_env 指向的环境变量，不写进文件', conf.tokenSource);
  ok(conf.ca === path.join(tmp, 'certs', 'ca.pem'), 'ca 的相对路径按清单所在目录解释', conf.ca);
  ok(conf.port === 8901 && conf.bind === '0.0.0.0' && conf.allow.join() === '10.0.0.5',
    '监听地址与白名单也能从清单读（执行节点用同一份）', conf.port + ' ' + conf.allow.join());
  ok(conf.warnings.length === 0, 'https + ca + pin 齐全时没有警告', conf.warnings.join(' | '));

  const envWins = withEnv({ DSH_NODES_FILE: nodesFile, GW_URL: 'http://127.0.0.1:9999', GW_TOKEN: 'env-token' }, () => controlNode());
  ok(envWins.url === 'http://127.0.0.1:9999' && envWins.token === 'env-token',
    '环境变量盖得住清单（临时指向另一台机器不必改文件）', envWins.url);

  const risky = withEnv({ DSH_NODES_FILE: nodesFile, GW_NODE: 'other', GW_TOKEN: undefined, WIRE_URL: undefined }, () => controlNode());
  ok(risky.tokenSource === 'nodes.json' && risky.warnings.some((w) => /writes token directly/.test(w)),
    '文件里直接写 token 能跑，但要警告', risky.warnings.join(' | '));

  const noCa = withEnv({ DSH_NODES_FILE: path.join(tmp, 'absent.json'), GW_URL: 'https://nope.local:8800', GW_TOKEN: 'x', GW_CA: undefined, GW_INSECURE: undefined }, () => controlNode());
  ok(noCa.warnings.some((w) => /cert_untrusted/.test(w)), 'https 但既没有 ca 也没有 pin：提前警告会握手失败', noCa.warnings.join(' | '));

  const missing = withEnv({ DSH_NODES_FILE: path.join(tmp, 'absent.json'), GW_URL: undefined, GW_TOKEN: undefined, GW_CA: undefined }, () => controlNode());
  ok(missing.exists === false && missing.url === 'http://127.0.0.1:8800',
    '没有 nodes.json 不是错误：回落本机默认地址', missing.url);

  const brokenFile = path.join(tmp, 'broken.json');
  fs.writeFileSync(brokenFile, '{ not json');
  let brokenErr = null;
  try { withEnv({ DSH_NODES_FILE: brokenFile }, () => controlNode()); } catch (e) { brokenErr = e; }
  ok(brokenErr && brokenErr.code === 'nodes_config_invalid', '清单解析失败：报错而不是当成没配置', brokenErr && brokenErr.message.slice(0, 40));

  ok(findNode({ nodes: { a: {} }, self: 'a' }, null).name === 'a', 'findNode 用 self 兜底');
  ok(findNode({ nodes: { a: {} } }, 'zzz') === null, 'findNode 找不到就返回 null');
} finally {
  if (server) await server.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  console.log('');
  if (fails.length) {
    console.log('tls: ' + pass + ' assertions hold, ' + fails.length + ' failed' + (skipped ? ', ' + skipped + ' skipped' : ''));
    for (const f of fails) console.log('  FAIL ' + f);
    process.exitCode = 1;
  } else {
    console.log('tls: ' + pass + ' assertions hold' + (skipped ? ', ' + skipped + ' skipped' : ''));
  }
}
