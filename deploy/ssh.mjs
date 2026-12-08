#!/usr/bin/env node
/**
 * SSH 传输：把「送代码上去」和「让节点说一句话」从 HTTP 执行口挪到 ssh。
 *
 * 只做一件事：拼命令行、起进程、把 exit / stdout / stderr 原样交回来。
 * 哪台机、哪个用户、哪把钥匙一律从 core/nodes.mjs 的 controlNode().ssh 来 ——
 * 这里不读环境变量、也不解析 nodes.json：配置只有一处（R33 挡这个）。
 *
 * 为什么值得一条独立通道：ap deploy push 现在走 8767 的 /exec，而 /exec 活在
 * nodes/mac/agent.mjs 里。节点进程崩了，那条路就一起没了。sshd 是另一个进程，
 * 所以它能在「代码坏了、服务起不来」的时候把新代码送上去并重启服务。
 *
 * Windows 上有个坑：C:/WINDOWS/System32/OpenSSH/ssh.exe 在某些机器上任何参数都
 * exit 255、零输出、零 stderr —— 看起来像「连不上」。所以不假设 PATH 里的就能用，
 * 逐个探 -V 并要求它真的报出版本号。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const SQ = String.fromCharCode(39);

/**
 * 候选可执行文件，按「更可能能用」排序。
 *
 * 不依赖 ProgramFiles / SystemRoot 环境变量：这两个变量在服务、计划任务、以及被别的
 * 程序清理过的环境里经常是空的，而空的 ProgramFiles 会让候选表直接少掉唯一可用的那份。
 */
export function sshCandidates(explicit) {
  const out = [];
  // 只认调用方给的（来自 core/nodes.mjs 的 conf.ssh.bin），这里不读环境变量：
  // 「用哪个 ssh」属于配置，配置只有一处（R33）。
  if (explicit) out.push(explicit);
  if (IS_WIN) {
    const pf = process.env.ProgramFiles || 'C:/Program Files';
    // Git 那份是已知可用的；系统自带的那份在部分机器上坏了，但也要探 ——
    // 「坏掉」必须被识别成坏掉，而不是因为没被探过就静默换成另一份。
    out.push(path.join(pf, 'Git', 'usr', 'bin', 'ssh.exe'));
    out.push(path.join(pf, 'OpenSSH', 'ssh.exe'));
    out.push(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'OpenSSH', 'ssh.exe'));
  } else {
    out.push('/usr/bin/ssh', '/opt/homebrew/bin/ssh', '/usr/local/bin/ssh');
  }
  out.push('ssh');
  return Array.from(new Set(out.filter(Boolean)));
}

/**
 * 探一个 ssh 是否真的能用。判据不是「文件存在」，而是它能报出版本号：
 * 坏掉的那份对任何参数都 exit 255，且什么都不打印。
 */
export function probeSsh(bin) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    let child;
    try {
      child = spawn(bin, ['-V'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      finish({ bin, ok: false, why: 'spawn 失败: ' + (e.code || e.message) });
      return;
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('error', (e) => finish({ bin, ok: false, why: 'spawn 失败: ' + (e.code || e.message) }));
    child.on('close', (code) => {
      const text = (out + err).trim();
      const m = text.match(/OpenSSH[^ ,]*_[0-9][^ ,]*/);
      if (code === 0 && m) {
        finish({ bin, ok: true, version: m[0] });
        return;
      }
      finish({
        bin,
        ok: false,
        why: code === 0 ? '没有版本号输出' : 'exit ' + code + (text ? ' / ' + text.slice(0, 80) : '，且没有任何输出'),
      });
    });
  });
}

/** 找到第一个能用的 ssh；全都不行时说清每个为什么不行。 */
export async function findSsh(explicit) {
  const tried = [];
  for (const bin of sshCandidates(explicit)) {
    const r = await probeSsh(bin);
    tried.push(r);
    if (r.ok) return { bin: r.bin, version: r.version, tried };
  }
  const err = new Error(
    '找不到可用的 ssh：' + tried.map((t) => t.bin + ' (' + t.why + ')').join('；'),
  );
  err.code = 'ssh_missing';
  err.tried = tried;
  throw err;
}

/**
 * POSIX 单引号转义：整段当一个参数传过去。
 * 用 fromCharCode 拼而不是写反斜杠，纯粹是为了这份源码能被 grep 干净地读。
 */
export function quote(s) {
  const BS = String.fromCharCode(92);
  return SQ + String(s).split(SQ).join(SQ + BS + SQ + SQ) + SQ;
}

/**
 * 远端命令怎么交给 shell。
 *
 * posix（默认）：远端 shell 是 zsh/bash，整段命令单引号括起来交给 -lc。
 * cmd：Windows 节点的 sshd 默认 shell 是 cmd.exe，它不认识单引号，所以要用
 *      双引号把 bash.exe 与命令各括一层。代价是命令里不能出现双引号 ——
 *      与其在这层做 cmd 的引号体操（它没有可移植的转义规则），不如直接拒绝。
 */
export function wrapCommand(cfg, cmd) {
  if (!cfg.remoteShell) return cmd;
  const kind = cfg.remoteShellKind || 'posix';
  if (kind === 'cmd') {
    if (String(cmd).includes('"')) {
      throw new Error('cmd 模式的远端命令不能含双引号：' + String(cmd).slice(0, 80));
    }
    return '"' + cfg.remoteShell + '" -c "' + cmd + '"';
  }
  return quote(cfg.remoteShell) + ' -lc ' + quote(cmd);
}

/** 目标串 user@host；user 为空时交给 ssh 自己决定（默认本机用户名）。
 *  host 里自带 user@ 时以它为准并去掉前缀 —— DSH_SSH_HOST=you@mac 是很自然的写法，
 *  直接拼会得到 you@you@mac，报的却是「Permission denied」，看不出是拼坏了。 */
export function target(cfg) {
  const host = String(cfg.host || '');
  const at = host.indexOf('@');
  if (at > 0) return host;
  return cfg.user ? cfg.user + '@' + host : host;
}

export function baseArgs(cfg) {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=' + Math.max(1, Math.round((cfg.connectTimeoutMs || 8000) / 1000)),
    '-o',
    'StrictHostKeyChecking=accept-new',
    ...(cfg.port && Number(cfg.port) !== 22 ? ['-p', String(cfg.port)] : []),
    ...(cfg.key ? ['-i', cfg.key] : []),
    target(cfg),
  ];
}

/** 跑一条远端命令。input 给了就写进 stdin（上传就走这条路）。 */
export function run(cfg, cmd, opts = {}) {
  const bin = opts.bin || cfg.bin;
  const timeoutMs = opts.timeoutMs || cfg.timeoutMs || 120000;
  let argv;
  try {
    argv = baseArgs(cfg).concat(['--', wrapCommand(cfg, cmd)]);
  } catch (e) {
    return Promise.resolve({ code: -1, stdout: '', stderr: e.message, ms: 0 });
  }
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(bin, argv, {
        stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: 'spawn 失败: ' + (e.code || e.message), ms: 0 });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (v) => {
      if (!settled) {
        settled = true;
        resolve(Object.assign({ ms: Date.now() - t0 }, v));
      }
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退出 */
      }
      finish({ code: -1, stdout: out, stderr: err + ' (超时 ' + timeoutMs + 'ms，已杀进程)', timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ code: -1, stdout: out, stderr: err + (e.code || e.message) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ code: code === null ? -1 : code, stdout: out, stderr: stripNoise(err), raw: err });
    });
    if (opts.input) {
      child.stdin.on('error', () => {
        /* 远端提前关闭时 EPIPE 是正常的 */
      });
      child.stdin.end(opts.input);
    }
  });
}

/**
 * 剥掉 ssh 客户端每次连接都会打的 post-quantum 升级提示。
 * 它只说明「客户端比服务端旧」，跟这次命令成不成功无关；留在 stderr 里会把
 * 每一次真正的失败信息淹掉（一条部署里有十几个 ssh 调用）。原文仍留在 raw 字段。
 */
export function stripNoise(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((l) => !/post-quantum|store now, decrypt later|openssh\.com\/pq\.html/i.test(l))
    .join('\n')
    .trim();
}

/** 远端 sha256：macOS 只有 shasum，Linux 与 Git-bash 有 sha256sum。 */
/**
 * 取 sha256 的第一列。不用 cut -d" "：那道双引号在 cmd 模式（Windows 节点）会被
 * wrapCommand 直接拒绝。head -c 64 在两种远端 shell 下都一样，且没有引号问题。
 */
const SHA_CMD =
  'if command -v sha256sum >/dev/null 2>&1; then sha256sum %s | head -c 64; ' +
  'else shasum -a 256 %s | head -c 64; fi';

/**
 * 上传：把本地文件按字节灌进远端的 cat > 路径，再让远端自己算一遍 sha256。
 * 为什么不用 scp：Windows 上有 -O/-T 的兼容分歧，而我们只要「把字节放到那个路径」。
 * 顺带 sha256 能让「传了一半」变成硬失败，而不是等到解包时才炸。
 */
export async function upload(cfg, localPath, remotePath, opts = {}) {
  const buf = fs.readFileSync(localPath);
  const localSha = crypto.createHash('sha256').update(buf).digest('hex');
  const up = await run(cfg, 'cat > ' + quote(remotePath), {
    bin: opts.bin,
    input: buf,
    timeoutMs: opts.timeoutMs || 180000,
  });
  if (up.code !== 0) {
    return {
      ok: false,
      bytes: 0,
      sha256: localSha,
      error: 'ssh 写入失败: ' + (up.stderr || '').trim().slice(0, 300),
    };
  }
  const sum = await run(cfg, SHA_CMD.split('%s').join(quote(remotePath)), {
    bin: opts.bin,
    timeoutMs: 30000,
  });
  const remoteSha = String(sum.stdout || '').trim().split(/[ ,]+/).filter(Boolean).pop();
  if (!remoteSha) {
    return {
      ok: false,
      bytes: buf.length,
      sha256: localSha,
      error: '远端算不出 sha256: ' + (sum.stderr || '').trim().slice(0, 200),
    };
  }
  return { ok: remoteSha === localSha, bytes: buf.length, sha256: localSha, remoteSha };
}

/**
 * 探活：在节点本机 curl 127.0.0.1 的 /health。
 *
 * 这是**存活**判断，不是信任判断：回环那一跳是本机自己，验不验证书都改变不了谁在答。
 * 证书是否可信由控制面从外面发的那次 HTTP(S) 请求负责，所以这里显式 -k 并把它标出来。
 */
export async function health(cfg, opts = {}) {
  const port = opts.port || 8800;
  const scheme = opts.tls ? 'https' : 'http';
  const cmd =
    'curl -sS -m 8 ' + (opts.tls ? '-k ' : '') + scheme + '://127.0.0.1:' + port + '/health';
  const r = await run(cfg, cmd, { bin: opts.bin, timeoutMs: 20000 });
  const insecure = Boolean(opts.tls);
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || 'curl exit ' + r.code).trim().slice(0, 200), insecure };
  }
  try {
    return { ok: true, json: JSON.parse(r.stdout), insecure };
  } catch {
    return { ok: false, error: '不是 JSON：' + String(r.stdout || '').slice(0, 120), insecure };
  }
}

/** 连通性探针：一条 echo 能回来就算通。 */
export async function reachable(cfg, opts = {}) {
  const r = await run(cfg, 'echo SSH_OK', { bin: opts.bin, timeoutMs: opts.timeoutMs || 15000 });
  return {
    ok: r.code === 0 && String(r.stdout).includes('SSH_OK'),
    code: r.code,
    stderr: (r.stderr || '').trim().slice(0, 300),
    ms: r.ms,
  };
}
