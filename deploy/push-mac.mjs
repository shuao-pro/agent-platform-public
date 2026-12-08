#!/usr/bin/env node
/**
 * 一条命令把仓库部署到 Mac 执行节点（Windows 侧跑）。
 *
 *   node deploy/push-mac.mjs             # 打包 → 上传 → 解包 → swap → 验证
 *   node deploy/push-mac.mjs --check     # 只让节点预检新代码，不切换
 *   node deploy/push-mac.mjs --no-swap   # 只把代码送到 ~/src/agent-platform
 *
 * 走的是节点的直连执行口（默认看 nodes.json 的 wire，网线）。为什么不用 Taildrop：
 * 它偶尔返回 rc=0 但文件没落地；为什么不用切 base64 片段：一个 270KB 的包要传
 * 300 多次 /exec，中途失败就是半包。所以节点提供了 POST /upload（单次流式落盘）。
 *
 * 前置：节点已在跑且版本包含 /upload（第一次升级这个能力本身要用旧的 push 方式）。
 * 环境变量：DSH_WIRE_URL / DSH_WIRE_TOKEN / DSH_GATEWAY_TOKEN / DSH_MAC_REPO / DSH_MAC_HOME
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { controlNode, tlsOf } from '../core/nodes.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
/**
 * 地址与令牌只从 core/nodes.mjs 取（环境变量 > nodes.json > 本机默认）。
 * 直连口的令牌不再有写死的默认值：拿不到就明确报错，而不是发一枚
 * 只在这台机器上碰巧有效的字符串去撞 401。
 */
const CONF = controlNode();
const WIRE = process.env.DSH_WIRE_URL || CONF.wire || (() => {
  try {
    const u = new URL(CONF.url);
    u.port = '8767';
    return u.origin;
  } catch {
    return 'http://127.0.0.1:8767';
  }
})();
const WIRE_TOKEN = process.env.DSH_WIRE_TOKEN || '';
const GW_TOKEN = process.env.DSH_GATEWAY_TOKEN || CONF.token;
const MAC_REPO = process.env.DSH_MAC_REPO || '~/src/agent-platform';
const SWAP_LOG = '/tmp/dsh-swap.log';
const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has('--check');
const NO_SWAP = args.has('--no-swap');

// 凭据没有默认值：仓库里不留令牌。
if (!WIRE_TOKEN) {
  console.error('需要 DSH_WIRE_TOKEN（执行通道令牌）：DSH_WIRE_TOKEN=<令牌> node deploy/push-mac.mjs');
  process.exit(2);
}
if (!GW_TOKEN) {
  console.error('需要 DSH_GATEWAY_TOKEN（网关令牌）：DSH_GATEWAY_TOKEN=<令牌> node deploy/push-mac.mjs');
  process.exit(2);
}

const ts = () => new Date().toISOString().slice(11, 19);
const log = (msg) => console.log('[' + ts() + '] ' + msg);

function request(url, { method = 'GET', body = null, headers = {}, timeoutMs = 120000 } = {}) {
  const u = new URL(url);
  const secure = u.protocol === 'https:';
  const mod = secure ? https : http;
  // 证书与 pin 跟网关共用一份配置：直连口和 API 口在同一台机器上，
  // 信任策略不该因为「走的是哪个端口」而不同。
  const tlsOpts = secure ? tlsOf(CONF) : {};
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        ...tlsOpts,
        host: u.hostname,
        port: u.port || (secure ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: Object.assign(
          { 'X-DSH-Token': GW_TOKEN, Authorization: 'Bearer ' + WIRE_TOKEN },
          body ? { 'Content-Length': String(body.length) } : {},
          headers,
        ),
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 保留 text */
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function exec(cmd, timeout = 120) {
  const r = await request(WIRE + '/exec', {
    method: 'POST',
    body: Buffer.from(JSON.stringify({ cmd, timeout })),
    headers: { 'Content-Type': 'application/json' },
    timeoutMs: (timeout + 30) * 1000,
  });
  if (r.status !== 200 || !r.json) throw new Error('exec failed: ' + r.status + ' ' + r.text.slice(0, 200));
  return r.json;
}

async function waitWireUp(maxMs = 90000) {
  const started = Date.now();
  while (Date.now() - started < maxMs) {
    try {
      const r = await request(WIRE + '/ping', { timeoutMs: 3000 });
      if (r.status === 200) return Math.round((Date.now() - started) / 100) / 10;
    } catch {
      /* 还在重启 */
    }
    await sleep(500);
  }
  return -1;
}

/** Windows 上 PATH 里的 tar 可能是 MSYS 的（它把 D:\... 当成远程主机名），
 * 优先用系统自带的 bsdtar。 */
function tarBin() {
  const sys = process.env.SystemRoot || 'C:\\Windows';
  const cand = path.join(sys, 'System32', 'tar.exe');
  return fs.existsSync(cand) ? cand : 'tar';
}

function pack() {
  const out = path.join(ROOT, '.push-mac.tgz');
  execFileSync(
    tarBin(),
    [
      '-czf',
      out,
      '--exclude=.git',
      '--exclude=runtime',
      '--exclude=node_modules',
      '--exclude=./.push-mac.tgz',
      '--exclude=./*.tgz',
      // Electron 在 cwd 落盘的字面路径缓存（约 1 MB 系统 db），不属于仓库内容
      '--exclude=./%SystemDrive%',
      '--exclude=__pycache__',
      '-C',
      ROOT,
      '.',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const size = fs.statSync(out).size;
  log('打包 ' + Math.round(size / 1024) + ' KB → ' + path.basename(out));
  return { file: out, size };
}

async function main() {
  const t0 = Date.now();
  const ping = await waitWireUp(5000);
  if (ping < 0) throw new Error('连不上执行口 ' + WIRE + '（网线通吗？地址见 ap nodes；节点在跑吗？）');
  log('执行口可达 ' + WIRE);

  const { file, size } = pack();

  // ---- 1. 上传整包 -------------------------------------------------------
  const remote = '/tmp/dsh-push-' + Date.now() + '.tgz';
  const up = await request(WIRE + '/upload?path=' + encodeURIComponent(remote), {
    method: 'POST',
    body: fs.readFileSync(file),
    headers: { 'Content-Type': 'application/octet-stream' },
    timeoutMs: 180000,
  });
  if (up.status !== 200 || !up.json || !up.json.ok) {
    throw new Error('上传失败：' + up.status + ' ' + up.text.slice(0, 300));
  }
  if (up.json.bytes !== size) throw new Error('上传字节数不符：本地 ' + size + '，节点 ' + up.json.bytes);
  log('上传完成 ' + up.json.bytes + ' B  sha256 ' + String(up.json.sha256).slice(0, 12) + '…  →  ' + remote);

  // ---- 2. 解包到 ~/src/agent-platform ------------------------------------
  const unpack = await exec(
    'set -e; cd; rm -rf ' + MAC_REPO + '.new; mkdir -p ' + MAC_REPO + '.new; ' +
      'tar -xzf ' + remote + ' -C ' + MAC_REPO + '.new; rm -f ' + remote + '; ' +
      'rm -rf ' + MAC_REPO + '; mv ' + MAC_REPO + '.new ' + MAC_REPO + '; ' +
      'echo UNPACKED $(cd ' + MAC_REPO + ' && ls | tr "\\n" " ")',
    180,
  );
  if (unpack.exit !== 0) throw new Error('解包失败：' + (unpack.stderr || '').slice(0, 400));
  log('解包完成：' + String(unpack.stdout || '').trim());

  if (NO_SWAP) {
    log('--no-swap：代码已送到 ' + MAC_REPO + '，没有切换。收尾 ' + Math.round((Date.now() - t0) / 100) / 10 + 's');
    return;
  }

  // ---- 3. 让节点自己换（detach + 预检 + 回滚，见 deploy/mac/swap.sh）-----
  const flag = CHECK_ONLY ? '--check' : '';
  log(CHECK_ONLY ? '让节点预检新代码（不切换）' : '让节点切换（会重启 agent，连接会断一下）');
  const swap = await exec('zsh ' + MAC_REPO + '/deploy/mac/swap.sh ' + flag, 60);
  if (swap.exit !== 0) {
    throw new Error('swap 启动失败：' + (swap.stdout || '') + (swap.stderr || ''));
  }
  const started = String(swap.stdout || '')
    .split('\n')
    .find((l) => l.includes('已在独立 session 启动') || l.includes('CHECK_OK'));
  log(started || 'swap 已启动');

  if (CHECK_ONLY) {
    // --check 是前台跑的，输出已经在 stdout 里
    const out = String(swap.stdout || '');
    log(out.includes('CHECK_OK') ? 'CHECK_OK 新代码自检通过' : '预检没通过，看上面的输出');
    process.exitCode = out.includes('CHECK_OK') ? 0 : 1;
    return;
  }

  // ---- 4. 等日志出现结论（通道中途会断，所以要重试）---------------------
  const deadline = Date.now() + 180000;
  let text = '';
  while (Date.now() < deadline) {
    await sleep(1000);
    try {
      const tail = await exec('tail -60 ' + SWAP_LOG, 15);
      text = String(tail.stdout || '');
      if (text.includes('SWAP_OK') || text.includes('SWAP_ROLLED_BACK') || text.includes('\n!! ')) break;
    } catch {
      /* 通道还在重启 */
    }
  }
  if (!text) throw new Error('180s 内没读到切换日志 ' + SWAP_LOG);
  log('切换完成（+' + Math.round((Date.now() - t0) / 1000) + 's）');

  const lastSwap = text.slice(Math.max(0, text.lastIndexOf('SWAP_OK')));

  const healthUrl = (() => {
    // 健康检查打 API 口（8800），协议跟直连口一致：上了 https 就别再回落到明文。
    const u = new URL(WIRE);
    u.port = String(CONF.port || 8800);
    return u.origin + '/health';
  })();
  const health = await request(healthUrl, { timeoutMs: 8000 }).catch(
    () => null,
  );
  const h = health && health.json;
  if (!h || h.ok !== true) throw new Error('节点 /health 不正常：' + (health ? health.text.slice(0, 200) : 'no response'));
  log('健康：node ' + h.node_id + '  workers ' + (h.workers ? h.workers : '?') + '  uptime ' + h.uptime_s + 's');
  if (typeof h.uptime_s === 'number' && h.uptime_s > 300) {
    log('注意：进程已跑 ' + h.uptime_s + 's，可能没有真的重启（检查 launchctl）');
  }

  if (!text.includes('SWAP_OK')) {
    console.error(text.split('\n').slice(-25).join('\n'));
    throw new Error(text.includes('SWAP_ROLLED_BACK') ? '新版本没通过健康检查，节点已自动回滚' : '没有在日志里看到 SWAP_OK');
  }
  const commit = (lastSwap.match(/commit=(\S+)/) || [])[1] || '?';
  log('SWAP_OK  commit ' + commit + '  总耗时 ' + Math.round((Date.now() - t0) / 100) / 10 + 's');
  log('下一步：node deploy/check.mjs（端到端自检）');
}

main().catch((err) => {
  console.error('!! ' + (err && err.message ? err.message : err));
  process.exitCode = 1;
});
