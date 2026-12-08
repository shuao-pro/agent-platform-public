#!/usr/bin/env node
/**
 * 生成一套自签证书：一个本地 CA + 一张服务端叶子证书。
 *
 * 为什么不用 openssl 的 snakeoil 或者「客户端跳过校验」：
 *   - 跳过校验等于没有 TLS，中间人只要拿到 IP 就能冒充节点；
 *   - 用系统信任的证书需要域名与公网 CA，局域网里做不到；
 *   - 自建 CA + 控制面显式信任这张 CA（或钉住指纹），是局域网里能真正
 *     挡住冒充的最小做法。
 *
 * 用法：
 *   node deploy/certs.mjs                    # 生成到 $DSH_AGENT_HOME/certs
 *   node deploy/certs.mjs --san DNS:mac.local,IP:203.0.113.9
 *   node deploy/certs.mjs --check            # 只读，打印现有证书
 *
 * 产物：ca.pem / ca-key.pem / node.pem / node-key.pem（私钥 0600）。
 * 私钥不进版本库，也不该离开这台机器。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { AGENT_HOME } from '../core/paths.mjs';
import { getLang, pickLang, setLang, stripLangArgs, t } from '../core/i18n.mjs';
import { normalizePin } from '../core/tls.mjs';

const ARG = stripLangArgs(process.argv.slice(2));
setLang(pickLang({ explicit: ARG.lang, argv: ARG.argv }));
process.env.AP_LANG = getLang();

function usage() {
  console.log(
    [
      t('deploy/certs.mjs —— 为执行节点生成自签证书', 'deploy/certs.mjs — self-signed certs for an execution node'),
      '',
      t('用法: node deploy/certs.mjs [选项]', 'Usage: node deploy/certs.mjs [options]'),
      '',
      '  --dir <dir>      ' + t('输出目录（默认 $DSH_AGENT_HOME/certs）', 'output dir (default $DSH_AGENT_HOME/certs)'),
      '  --san <列表>     ' + t('额外 SAN，逗号分隔，如 DNS:mac.local,IP:203.0.113.9', 'extra SANs, comma separated'),
      '  --days <n>       ' + t('叶子证书有效期（默认 825）', 'leaf lifetime in days (default 825)'),
      '  --ca-days <n>    ' + t('CA 有效期（默认 3650）', 'CA lifetime in days (default 3650)'),
      '  --force          ' + t('覆盖已有证书', 'overwrite existing files'),
      '  --check          ' + t('只打印现有证书，不生成', 'print the existing cert and exit'),
      '  -L, --lang <zh|en>',
      '',
      t('退出码：0 成功 / 1 失败 / 2 用法错误', 'Exit: 0 ok / 1 failed / 2 usage'),
    ].join('\n'),
  );
}

function die(msg, code = 1) {
  console.error(t('certs: ', 'certs: ') + msg);
  process.exit(code);
}

function parse(argv) {
  const o = { dir: '', san: '', days: 825, caDays: 3650, force: false, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      usage();
      process.exit(0);
    } else if (a === '--check') o.check = true;
    else if (a === '--force') o.force = true;
    else if (a === '--dir') o.dir = argv[++i] || '';
    else if (a === '--san') o.san = argv[++i] || '';
    else if (a === '--days') o.days = Number(argv[++i]);
    else if (a === '--ca-days') o.caDays = Number(argv[++i]);
    else if (a.startsWith('-')) die(t('未知选项 ' + a, 'unknown option ' + a), 2);
    else die(t('多余的参数 ' + a, 'unexpected argument ' + a), 2);
  }
  if (!Number.isFinite(o.days) || o.days < 1) die(t('--days 必须是正整数', '--days must be a positive integer'), 2);
  if (!Number.isFinite(o.caDays) || o.caDays < 1) die(t('--ca-days 必须是正整数', '--ca-days must be a positive integer'), 2);
  return o;
}

/**
 * 找 openssl。节点机上通常有（macOS 自带 LibreSSL、Windows 装了 Git 就有），
 * 找不到就明确说「装在哪都行，用 OPENSSL 指过来」，不要自己拼一个半吊子 ASN.1。
 */
function findOpenssl() {
  const cands = [
    process.env.OPENSSL,
    'openssl',
    'C:/Program Files/Git/usr/bin/openssl.exe',
    'C:/Program Files/Git/mingw64/bin/openssl.exe',
    '/usr/bin/openssl',
    '/usr/local/bin/openssl',
    '/opt/homebrew/bin/openssl',
  ].filter(Boolean);
  for (const c of cands) {
    try {
      execFileSync(c, ['version'], { stdio: 'pipe' });
      return c;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

/** 这台机器在局域网里该怎么被叫：hostname 已经是 foo.local 就不再补 .local。 */
function hostName() {
  const host = os.hostname();
  return /\.local$/i.test(host) ? host : host + '.local';
}

function localSans() {
  const host = os.hostname();
  // macOS 的 hostname 常已经是 foo.local，再补一次就得到 foo.local.local ——
  // 不报错，只是证书里多一个没人用的名字，看 --check 的人会以为是 bug。
  const names = [host];
  if (!/\.local$/i.test(host)) names.push(host + '.local');
  const out = names.map((n) => 'DNS:' + n).concat(['IP:127.0.0.1', 'IP:::1']);
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push('IP:' + ni.address);
    }
  }
  return Array.from(new Set(out));
}

function describe(certPath) {
  const pem = fs.readFileSync(certPath);
  const x = new crypto.X509Certificate(pem);
  const fp = crypto.createHash('sha256').update(x.raw).digest('hex');
  const days = Math.floor((new Date(x.validTo).getTime() - Date.now()) / 86400000);
  return {
    subject: x.subject.replace(/\n/g, ', '),
    issuer: x.issuer.replace(/\n/g, ', '),
    alt: x.subjectAltName || '',
    valid_to: x.validTo,
    days,
    sha256: fp,
    pin: normalizePin(fp),
  };
}

const o = parse(ARG.argv);
// 也认环境变量：install.sh 那边靠 shell 拼参数，而 zsh 默认不做单词切分，
// 两个入口都留着，比赌某一种写法稳。
if (!o.san && process.env.DSH_TLS_SAN) o.san = process.env.DSH_TLS_SAN;
const dir = path.resolve(o.dir || path.join(AGENT_HOME, 'certs'));
const files = {
  ca: path.join(dir, 'ca.pem'),
  caKey: path.join(dir, 'ca-key.pem'),
  cert: path.join(dir, 'node.pem'),
  key: path.join(dir, 'node-key.pem'),
};

if (o.check) {
  if (!fs.existsSync(files.cert)) die(t('没有证书：' + files.cert, 'no cert at ' + files.cert));
  const info = describe(files.cert);
  console.log(t('证书 ', 'cert   ') + files.cert);
  console.log('  subject   ' + info.subject);
  console.log('  issuer    ' + info.issuer);
  console.log('  san       ' + info.alt);
  console.log('  valid_to  ' + info.valid_to + ' (' + t('还剩 ' + info.days + ' 天', info.days + ' days left') + ')');
  console.log('  sha256    ' + info.sha256);
  process.exit(0);
}

const openssl = findOpenssl();
if (!openssl) {
  die(
    t(
      '找不到 openssl。装一个（macOS 自带、Windows 装了 Git 就有），或用 OPENSSL=/path/to/openssl 指定',
      'openssl not found. install it (macOS ships one; Windows has one with Git) or set OPENSSL=/path/to/openssl',
    ),
  );
}

if (!o.force) {
  for (const f of Object.values(files)) {
    if (fs.existsSync(f)) die(t('已存在 ' + f + '，加 --force 覆盖', f + ' exists, pass --force to overwrite'));
  }
}
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const sans = Array.from(
  new Set(
    localSans().concat(
      String(o.san || '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ),
);
const ext = path.join(dir, 'node.ext.cnf');
fs.writeFileSync(
  ext,
  [
    'basicConstraints = critical,CA:FALSE',
    'keyUsage = critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage = serverAuth,clientAuth',
    'subjectAltName = ' + sans.join(','),
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid,issuer',
    '',
  ].join('\n'),
);

const run = (args) => execFileSync(openssl, args, { stdio: ['ignore', 'pipe', 'pipe'] });

try {
  // 1) CA：自签、只用于签这一张叶子证书
  run([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-keyout', files.caKey, '-out', files.ca,
    '-days', String(o.caDays), '-subj', '/CN=agent-platform local CA/O=agent-platform',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  // 2) 叶子证书
  const csr = path.join(dir, 'node.csr');
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', files.key, '-out', csr, '-subj', '/CN=' + os.hostname()]);
  run([
    'x509', '-req', '-in', csr, '-CA', files.ca, '-CAkey', files.caKey, '-CAcreateserial',
    '-days', String(o.days), '-sha256', '-extfile', ext, '-out', files.cert,
  ]);
  for (const tmp of [csr, path.join(dir, 'ca.srl')]) {
    try { fs.unlinkSync(tmp); } catch { /* 没有就算了 */ }
  }
  try { fs.unlinkSync(ext); } catch { /* 同上 */ }
} catch (e) {
  die(t('openssl 失败：', 'openssl failed: ') + String((e.stderr || e.message || e)).slice(0, 400));
}

for (const f of [files.key, files.caKey]) {
  try { fs.chmodSync(f, 0o600); } catch { /* Windows 上 chmod 只是近似 */ }
}

const leaf = describe(files.cert);
const ca = describe(files.ca);
console.log(t('已生成 ', 'generated ') + dir);
console.log('  ' + files.ca + '     (' + t('CA', 'CA') + ', ' + ca.days + t(' 天', 'd') + ')');
console.log('  ' + files.cert + '   (' + t('叶子', 'leaf') + ', ' + leaf.days + t(' 天', 'd') + ')');
console.log('  ' + files.key + ' ' + t('（私钥，600）', '(private key, 0600)'));
console.log('');
console.log('  san       ' + leaf.alt);
console.log('  sha256    ' + leaf.sha256);
console.log('');
console.log(
  t(
    '节点侧（执行节点启动时）：',
    'On the execution node (at startup):',
  ),
);
console.log('  DSH_TLS_CERT=' + files.cert);
console.log('  DSH_TLS_KEY=' + files.key);
console.log('  DSH_TLS_REQUIRE=1');
console.log('');
console.log(t('控制面侧（nodes.json 里这一个节点）：', 'On the control plane (this node in nodes.json):'));
console.log(
  JSON.stringify(
    { version: 1, self: os.hostname(), nodes: { [os.hostname()]: { url: 'https://' + hostName() + ':8800', ca: files.ca, pin: leaf.sha256 } } },
    null,
    2,
  ),
);
