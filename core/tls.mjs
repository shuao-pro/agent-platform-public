/**
 * TLS 的唯一入口。
 *
 * 为什么要有一个单独的模块：证书怎么读、什么时候必须失败、客户端信任谁，
 * 这三件事散在 http/sse/gateway/check 里就会各写一份，然后必然出现
 * 「服务端起了 TLS、客户端还在校验证书链可是没给 CA」这种半瘫状态。
 *
 * 两条硬约定：
 *   1. 声明了要 TLS 却没有证书，必须启动即失败（fail closed），不许静默降级成明文。
 *      这个仓库已经因为「配置错只打一行 warning 就继续跑」吃过一次大亏（见 1.60）。
 *   2. 校验失败不许自动重试成明文。给人看的错误码只有三个：
 *      tls_required / cert_untrusted / cert_pin_mismatch。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import https from 'node:https';
import { str, bool } from './config.mjs';

/**
 * 读一个文件，读不到就抛。路径写错是配置错误，不是运行时抖动，
 * 所以既不允许返回 undefined 让 https 去猜，也不允许吞掉。
 */
function readPem(p, what) {
  try {
    return fs.readFileSync(p);
  } catch (e) {
    const err = new Error(what + ' 读不到: ' + p + ' (' + (e.code || e.message) + ')');
    err.code = 'tls_config_invalid';
    throw err;
  }
}

function resolveOne(p) {
  if (!p) return null;
  // 相对路径按数据目录解释，和 nodes.json 里的写法一致。
  return p;
}

/** 服务端是否被要求必须加密（无论证书有没有配好）。 */
export function tlsRequired() {
  return bool('DSH_TLS_REQUIRE', false);
}

/** 有没有为服务端配好证书。 */
export function tlsConfigured() {
  return Boolean(str('DSH_TLS_CERT') && str('DSH_TLS_KEY'));
}

/**
 * 服务端参数。返回 { enabled: false } 或可直接塞给 https.createServer 的对象。
 * overrides 允许 nodes.json 里给单个节点写 cert/key（相对路径已由调用方解析）。
 */
export function serverTls(overrides = {}) {
  const certPath = overrides.cert || str('DSH_TLS_CERT');
  const keyPath = overrides.key || str('DSH_TLS_KEY');
  const minVersion = overrides.minVersion || str('DSH_TLS_MIN_VERSION', 'TLSv1.2');
  const clientCaPath = overrides.clientCa || str('DSH_TLS_CLIENT_CA');

  if (!certPath || !keyPath) {
    if (tlsRequired()) {
      const err = new Error('DSH_TLS_REQUIRE=1 但没有 DSH_TLS_CERT/DSH_TLS_KEY：拒绝以明文启动（tls_required）');
      err.code = 'tls_required';
      throw err;
    }
    return { enabled: false };
  }

  const opts = {
    enabled: true,
    certPath: resolveOne(certPath),
    keyPath: resolveOne(keyPath),
    key: readPem(resolveOne(keyPath), 'TLS 私钥'),
    cert: readPem(resolveOne(certPath), 'TLS 证书'),
    minVersion,
    requestCert: false,
    rejectUnauthorized: false,
  };
  if (clientCaPath) {
    // 双向认证：客户端也要出示由这个 CA 签的证书。开了就必须拒绝无证书连接，
    // 否则「请求了证书」只是个礼貌的询问。
    opts.ca = readPem(resolveOne(clientCaPath), '客户端 CA');
    opts.requestCert = true;
    opts.rejectUnauthorized = true;
    opts.clientCaPath = resolveOne(clientCaPath);
  }
  return opts;
}

/** 服务端对外自述（/health 里给控制面看，不泄露私钥）。 */
export function describeServerTls(tls) {
  if (!tls || !tls.enabled) return { enabled: false };
  let info = {};
  try {
    const x = new crypto.X509Certificate(tls.cert);
    info = {
      subject: x.subject.replace(/\n/g, ', '),
      alt: x.subjectAltName || '',
      valid_to: x.validTo,
      sha256: fingerprint(x),
    };
  } catch {
    /* 描述失败不影响服务本身 */
  }
  return Object.assign(
    { enabled: true, min_version: tls.minVersion || 'TLSv1.2', mutual: Boolean(tls.requestCert) },
    info,
  );
}

/** 证书指纹：去掉冒号的小写 hex。pin 用这个格式。 */
export function fingerprint(x509) {
  const raw = x509.raw || Buffer.alloc(0);
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/** 从裸 DER 算指纹（http.mjs 的 ctx 用）。 */
export function fingerprintOfRaw(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/** 归一化用户写的 pin：允许带冒号、允许 sha256// 前缀。 */
export function normalizePin(value) {
  const s = String(value || '').trim().toLowerCase().replace(/^sha256[=/]{1,2}/, '').replace(/[:]/g, '');
  return /^[0-9a-f]{64}$/.test(s) ? s : '';
}

/**
 * 客户端参数。https 才返回对象，http 返回 null（调用方据此决定要不要塞进 request options）。
 * 显式 overrides 优先于环境变量，环境变量优先于 nodes.json 条目（由调用方合并好再传进来）。
 */
export function clientTls(u, overrides = {}) {
  if (!u || u.protocol !== 'https:') return null;
  const caPath = overrides.ca || str('GW_CA') || str('DSH_TLS_CA');
  const insecure = overrides.insecure !== undefined ? overrides.insecure : bool('GW_INSECURE', false);
  const certPath = overrides.cert || str('GW_CLIENT_CERT');
  const keyPath = overrides.key || str('GW_CLIENT_KEY');
  const opts = {};
  if (caPath) {
    const p = readPem(caPath, 'CA 证书');
    opts.ca = p;
    opts.caPath = caPath;
  }
  if (insecure) opts.rejectUnauthorized = false;
  if (certPath && keyPath) {
    opts.cert = readPem(certPath, '客户端证书');
    opts.key = readPem(keyPath, '客户端私钥');
  }
  if (!Object.keys(opts).length) return null;
  return opts;
}

/**
 * 钉指纹时必须关掉 TLS 会话复用。
 *
 * 会话恢复（session resumption）复用的是一个 ticket：新 socket 上没有完整握手，
 * Node 的 getPeerCertificate() 会返回空对象。于是「钉住了」变成「查不到证书」，
 * 表现为随机的 cert_missing —— 而且只有并发才看得见（单连接一直复用同一个 socket，
 * 证书还在，测试里看不出问题；一开 max_concurrency>1 就整片失败）。
 * 宁可每次新连接多做一次完整握手，也不能让钉指纹变成抽签。
 */
let pinAgent = null;
export function pinnedAgent() {
  if (!pinAgent) pinAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxCachedSessions: 0 });
  return pinAgent;
}

/**
 * 在握手完成那一刻校验指纹，不对就掐断请求。http 与 sse 两个通道共用这一份，
 * 免得只修好一条 —— 事件流是最容易漏的那条（心跳在裸奔，谁也不会去看）。
 */
export function attachPinCheck(req, pin, onBad) {
  const want = normalizePin(pin);
  if (!want || !req) return;
  req.on('socket', (sock) => {
    if (!sock) return;
    const verify = () => {
      // 链校验没过的连接不查指纹：先报 cert_untrusted，再谈钉没钉对。
      if (sock.authorized === false) return;
      const bad = checkPin(sock, want);
      if (bad) {
        req.destroy();
        onBad(bad);
      }
    };
    if (sock.encrypted) verify();
    else sock.once('secureConnect', verify);
  });
}
/** 从一次握手过的 socket 上校验指纹。返回 null 表示通过，否则返回错误码。 */
export function checkPin(socket, expectedPin) {
  const want = normalizePin(expectedPin);
  if (!want) return null;
  const cert = socket.getPeerCertificate && socket.getPeerCertificate();
  if (!cert || !cert.raw) return 'cert_missing';
  try {
    const x = new crypto.X509Certificate(cert.raw);
    return fingerprint(x) === want ? null : 'cert_pin_mismatch';
  } catch {
    return 'cert_pin_mismatch';
  }
}
