#!/usr/bin/env node
/**
 * 一条命令把仓库部署到 Mac 执行节点（Windows 侧跑）。
 *
 *   node deploy/push-mac.mjs             # 打包 → 上传 → 解包 → swap → 验证
 *   node deploy/push-mac.mjs --check     # 只让节点预检新代码，不切换
 *   node deploy/push-mac.mjs --no-swap   # 只把代码送到 ~/src/agent-platform
 *   node deploy/push-mac.mjs --ssh       # 强制走 ssh（连不上就失败，不退回）
 *   node deploy/push-mac.mjs --http      # 强制走执行口（8767 的 /exec）
 *
 * 默认是 auto：有 ssh 配置就优先 ssh，连不上才退回执行口，并打印为什么退回。
 *
 * 为什么要有 ssh 这条路：执行口 /exec 活在 nodes/mac/agent.mjs 里。节点进程崩了，
 * 那条路就一起没了 —— 而那正好是最需要把新代码送上去的时候。sshd 是另一个进程，
 * 所以它是救火通道。反过来，ssh 没配好（没装公钥）时执行口仍然是最省事的，
 * 所以两边都留着，让它们互相兜底。
 *
 * 传输层只负责「送字节 / 跑命令 / 看一眼 health」；解包、切换、回滚仍然全在节点上由
 * deploy/mac/swap.sh 决定 —— 控制面不猜节点的目录结构。
 *
 * 环境变量：DSH_WIRE_URL / DSH_WIRE_TOKEN / DSH_GATEWAY_TOKEN / DSH_MAC_REPO / DSH_MAC_HOME
 *           DSH_SSH_HOST / DSH_SSH_USER / DSH_SSH_PORT / DSH_SSH_KEY （见 ap nodes）
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { controlNode, tlsOf } from '../core/nodes.mjs';
import * as ssh from './ssh.mjs';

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
/** 单引号常量：见解包那行，cmd 模式下远端命令不能出现双引号。 */
const QUOTE = String.fromCharCode(39);
const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has('--check');
const NO_SWAP = args.has('--no-swap');
const WANT = args.has('--ssh') ? 'ssh' : args.has('--http') ? 'http' : 'auto';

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

/** 健康检查打 API 口（8800），协议跟直连口一致：上了 https 就别再回落到明文。 */
function healthUrl() {
  const u = new URL(WIRE);
  u.port = String(CONF.port || 8800);
  return u.origin + '/health';
}

// ---- 传输层：两个实现，同一组方法 ----------------------------------------

/** 执行口：/upload + /exec，全部走节点进程。 */
function wireTransport() {
  return {
    kind: 'wire',
    label: '执行口 ' + WIRE,
    async check() {
      const started = Date.now();
      const maxMs = 5000;
      /** 最后一次见到的东西：非 200 的状态码，或网络错误码。用来把「没带钥匙」和「没开机」分开。 */
      let last = null;
      while (Date.now() - started < maxMs) {
        try {
          const r = await request(WIRE + '/ping', { timeoutMs: 3000 });
          if (r.status === 200) return { ok: true, ms: Date.now() - started };
          /**
           * 401/403 是结论，不是噪音：重试 5 秒也不会变对，而且会让人以为是节点没起来。
           */
          if (r.status === 401 || r.status === 403) {
            return {
              ok: false,
              why: '执行口拒绝了鉴权（' + r.status + '）：检查 DSH_WIRE_TOKEN / DSH_GATEWAY_TOKEN，或 nodes.json 的 token_env；只想走 ssh 就配 ssh 块（见 ap nodes）',
            };
          }
          last = r.status;
        } catch (e) {
          last = (e && e.code) || 'error';
        }
        await sleep(300);
      }
      return { ok: false, why: '连不上 ' + WIRE + '（网线通吗？地址见 ap nodes；节点在跑吗？）' + (last ? ' · 最后一次：' + last : '') };
    },
    async exec(cmd, timeout = 120) {
      const r = await request(WIRE + '/exec', {
        method: 'POST',
        body: Buffer.from(JSON.stringify({ cmd, timeout })),
        headers: { 'Content-Type': 'application/json' },
        timeoutMs: (timeout + 30) * 1000,
      });
      if (r.status !== 200 || !r.json) {
        return { code: -1, stdout: '', stderr: 'exec failed: ' + r.status + ' ' + r.text.slice(0, 200) };
      }
      return { code: r.json.exit || 0, stdout: String(r.json.stdout || ''), stderr: String(r.json.stderr || '') };
    },
    async up(remotePath, file, size) {
      const r = await request(WIRE + '/upload?path=' + encodeURIComponent(remotePath), {
        method: 'POST',
        body: fs.readFileSync(file),
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: 180000,
      });
      if (r.status !== 200 || !r.json || !r.json.ok) {
        return { ok: false, error: '上传失败：' + r.status + ' ' + r.text.slice(0, 300) };
      }
      return { ok: r.json.bytes === size, bytes: r.json.bytes, sha256: r.json.sha256, error: null };
    },
    async health() {
      const h = await request(healthUrl(), { timeoutMs: 8000 }).catch(() => null);
      if (!h) return { ok: false, error: 'no response' };
      return h.json && h.json.ok === true ? { ok: true, json: h.json } : { ok: false, error: h.text.slice(0, 200) };
    },
  };
}

/** ssh：另一条通道，不依赖节点进程。 */
async function sshTransport(cfg) {
  const found = await ssh.findSsh(cfg.bin);
  const c = Object.assign({}, cfg, { bin: found.bin });
  return {
    kind: 'ssh',
    label: 'ssh ' + found.version + ' → ' + ssh.target(c),
    version: found.version,
    async check() {
      const r = await ssh.reachable(c);
      return r.ok ? { ok: true, ms: r.ms } : { ok: false, why: r.stderr || 'exit ' + r.code };
    },
    exec(cmd, timeout = 120) {
      return ssh.run(c, cmd, { timeoutMs: (timeout + 30) * 1000 }).then((r) => ({
        code: r.code,
        stdout: r.stdout,
        stderr: r.stderr,
      }));
    },
    async up(remotePath, file) {
      const r = await ssh.upload(c, file, remotePath);
      return { ok: r.ok, bytes: r.bytes, sha256: r.sha256, error: r.error || (r.ok ? null : 'sha256 不一致：本地 ' + r.sha256 + '，远端 ' + r.remoteSha) };
    },
    async health() {
      const h = await ssh.health(c, { port: CONF.port || 8800, tls: /^https:/.test(WIRE) });
      return h.ok ? { ok: true, json: h.json, insecure: h.insecure } : { ok: false, error: h.error };
    },
  };
}

/**
 * 选通道。auto 的语义是「有 ssh 就用 ssh，用不了才退」，并且一定要把退回的原因
 * 打出来 —— 「为什么这次没走 ssh」是排障时第一个要问的问题。
 */
async function pickTransport() {
  if (WANT === 'http') return { t: wireTransport(), why: '--http 指定' };
  if (!CONF.ssh) {
    if (WANT === 'ssh') {
      throw new Error('--ssh 但没有 ssh 配置：在 nodes.json 里给节点加 ssh 块，或用 DSH_SSH_HOST（见 ap nodes）');
    }
    return { t: wireTransport(), why: '没有 ssh 配置' };
  }
  let t;
  try {
    t = await sshTransport(CONF.ssh);
  } catch (e) {
    if (WANT === 'ssh') throw e;
    return { t: wireTransport(), why: 'ssh 不可用（' + e.message + '）' };
  }
  const r = await t.check();
  if (r.ok) return { t, why: WANT === 'ssh' ? '--ssh 指定' : '有 ssh 配置且连得上' };
  if (WANT === 'ssh') throw new Error('ssh 连不上 ' + ssh.target(CONF.ssh) + '：' + r.why);
  return { t: wireTransport(), why: 'ssh 连不上（' + r.why + '）' };
}

/** Windows 上 PATH 里的 tar 可能是 MSYS 的（它把 D:\... 当成远程主机名），
 * 优先用系统自带的 bsdtar。 */
function tarBin() {
  const sys = process.env.SystemRoot || 'C:\\Windows';
  const cand = path.join(sys, 'System32', 'tar.exe');
  return fs.existsSync(cand) ? cand : 'tar';
}

function pack() {
  /**
   * 包放在仓库外的同级目录：GNU tar 在被归档的目录里写输出文件会报
   * "file changed as we read it" 并以 1 退出（Windows 的 bsdtar 容忍，Linux 不容忍），
   * 于是「打包」这一步会在 CI 上失败而在本机看着正常。放到外面谁都不抱怨。
   */
  const out = path.join(path.dirname(ROOT), '.' + path.basename(ROOT) + '-push-' + process.pid + '.tgz');
  execFileSync(
    tarBin(),
    [
      '-czf',
      out,
      '--exclude=.git',
      '--exclude=runtime',
      '--exclude=node_modules',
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
  return {
    file: out,
    size,
    /** 送完就删：这是临时产物，不该留在任何人的工作目录里。 */
    cleanup: () => {
      try {
        fs.rmSync(out, { force: true });
      } catch {
        /* 删不掉不影响部署结论 */
      }
    },
  };
}

async function main() {
  const t0 = Date.now();
  const picked = await pickTransport();
  const t = picked.t;
  log('通道 ' + t.label + '（' + picked.why + '）');
  const up = await t.check();
  if (!up.ok) throw new Error('节点不可达：' + (up.why || '未知原因'));
  log('通道可达 ' + (up.ms || 0) + 'ms');

  const { file, size, cleanup } = pack();
  try {
    await push(t, file, size, t0);
  } finally {
    cleanup();
  }
}

/** 打包之后的全流程。单独成函数，好让临时包一定有 finally 收尾。 */
async function push(t, file, size, t0) {
  // ---- 1. 上传整包 -------------------------------------------------------
  const remote = '/tmp/dsh-push-' + Date.now() + '.tgz';
  const sent = await t.up(remote, file, size);
  if (!sent.ok) throw new Error(sent.error || '上传失败');
  log('上传完成 ' + sent.bytes + ' B  sha256 ' + String(sent.sha256).slice(0, 12) + '…  →  ' + remote);

  // ---- 2. 解包到 ~/src/agent-platform ------------------------------------
  const unpack = await t.exec(
    'set -e; cd; rm -rf ' + MAC_REPO + '.new; mkdir -p ' + MAC_REPO + '.new; ' +
      'tar -xzf ' + remote + ' -C ' + MAC_REPO + '.new; rm -f ' + remote + '; ' +
      'rm -rf ' + MAC_REPO + '; mv ' + MAC_REPO + '.new ' + MAC_REPO + '; ' +
      'echo UNPACKED $(cd ' + MAC_REPO + ' && ls | tr ' + QUOTE + '\\n' + QUOTE + ' ' + QUOTE + ' ' + QUOTE + ')',
    180,
  );
  if (unpack.code !== 0) throw new Error('解包失败：' + (unpack.stderr || '').slice(0, 400));
  log('解包完成：' + String(unpack.stdout || '').trim());

  if (NO_SWAP) {
    log('--no-swap：代码已送到 ' + MAC_REPO + '，没有切换。收尾 ' + Math.round((Date.now() - t0) / 100) / 10 + 's');
    return;
  }

  // ---- 3. 让节点自己换（detach + 预检 + 回滚，见 deploy/mac/swap.sh）-----
  const flag = CHECK_ONLY ? '--check' : '';
  log(CHECK_ONLY ? '让节点预检新代码（不切换）' : '让节点切换（会重启 agent，连接会断一下）');
  const swap = await t.exec('zsh ' + MAC_REPO + '/deploy/mac/swap.sh ' + flag, 60);
  if (swap.code !== 0) {
    throw new Error('swap 启动失败：' + (swap.stdout || '') + (swap.stderr || ''));
  }
  const started = String(swap.stdout || '')
    .split('\n')
    .find((l) => l.includes('已在独立 session 启动') || l.includes('CHECK_OK'));
  log(started || 'swap 已启动');

  if (CHECK_ONLY) {
    const out = String(swap.stdout || '');
    log(out.includes('CHECK_OK') ? 'CHECK_OK 新代码自检通过' : '预检没通过，看上面的输出');
    process.exitCode = out.includes('CHECK_OK') ? 0 : 1;
    return;
  }

  // ---- 4. 等日志出现结论（执行口那条会中途断，所以要重试）-----------------
  const deadline = Date.now() + 180000;
  let text = '';
  while (Date.now() < deadline) {
    await sleep(1000);
    const tail = await t.exec('tail -60 ' + SWAP_LOG, 15);
    text = String(tail.stdout || '');
    if (text.includes('SWAP_OK') || text.includes('SWAP_ROLLED_BACK') || text.includes('\n!! ')) break;
  }
  if (!text) throw new Error('180s 内没读到切换日志 ' + SWAP_LOG);
  log('切换完成（+' + Math.round((Date.now() - t0) / 1000) + 's）');

  const lastSwap = text.slice(Math.max(0, text.lastIndexOf('SWAP_OK')));

  const health = await t.health();
  const h = health.json;
  if (!health.ok || !h) throw new Error('节点 /health 不正常：' + (health.error || 'no response'));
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
