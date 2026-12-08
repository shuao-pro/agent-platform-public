#!/usr/bin/env node
/**
 * SSH 传输与部署通道选择的测试。
 *
 * 为什么必须有一条真连 ssh 的用例：这条链路的失败模式全是「看起来通了」——
 *   - Windows 自带的 ssh.exe 坏了，任何参数都 exit 255 且零输出，看起来像连不上；
 *   - 命令里的引号在远端被 shell 吃掉；
 *   - 上传声称成功但字节少了一半，直到解包时才炸。
 * 所以这里不 mock ssh：有本地 sshd 就真连、真传、真跑命令；没有就跳过并说明。
 * 执行口那条用桩服务器，因为它要的只是 HTTP 形状（字节数、exit、JSON）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ssh from '../ssh.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const NODE = process.execPath;
const WIN = process.platform === 'win32';

let pass = 0;
const fails = [];
let skipped = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass += 1;
    console.log('ok   ' + name);
  } else {
    fails.push(name + (extra ? ' — ' + extra : ''));
    console.log('FAIL ' + name + (extra ? ' — ' + extra : ''));
  }
}
function skip(name, why) {
  skipped += 1;
  console.log('SKIP ' + name + ' — ' + why);
}

const TMP = path.join(REPO, 'runtime', 'ssh-test-' + process.pid);

function localCfg() {
  return {
    host: '127.0.0.1',
    user: process.env.AP_SSH_TEST_USER || String(os.userInfo().username).toLowerCase(),
    port: 22,
    key: process.env.AP_SSH_TEST_KEY || path.join(os.homedir(), '.ssh', 'id_ed25519'),
    remoteShell: WIN ? (process.env.ProgramFiles || 'C:/Program Files') + '/Git/bin/bash.exe' : '',
    remoteShellKind: WIN ? 'cmd' : 'posix',
    connectTimeoutMs: 5000,
    timeoutMs: 30000,
  };
}

/**
 * 异步起 push-mac：桩服务器就在本进程里，用 execFileSync 会把事件循环卡住，
 * 于是「服务器不响应」——那是测试自己的 bug，不是被测代码的。
 */
function push(argv, env, timeout = 60000) {
  return new Promise((resolve) => {
    const child = spawn(NODE, [path.join(REPO, 'deploy', 'push-mac.mjs')].concat(argv), {
      cwd: REPO,
      env,
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      out += c;
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    }, timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, out });
    });
  });
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });

  // ---- 1. 纯函数 ---------------------------------------------------------
  const BS = String.fromCharCode(92);
  const SQ = String.fromCharCode(39);
  ok(ssh.quote('plain') === SQ + 'plain' + SQ, 'quote 给普通字符串套一层单引号');
  ok(
    ssh.quote('a' + SQ + 'b') === SQ + 'a' + SQ + BS + SQ + SQ + 'b' + SQ,
    'quote 把内部单引号断开再接回去',
    ssh.quote('a' + SQ + 'b'),
  );
  ok(
    ssh.wrapCommand({ remoteShell: '/bin/zsh' }, 'echo hi') === SQ + '/bin/zsh' + SQ + ' -lc ' + SQ + 'echo hi' + SQ,
    'posix 远端：remoteShell 用 -lc 包一层',
  );
  ok(
    ssh.wrapCommand({ remoteShell: 'C:/Git/bin/bash.exe', remoteShellKind: 'cmd' }, 'echo hi') ===
      '"C:/Git/bin/bash.exe" -c "echo hi"',
    'cmd 远端：双引号包一层',
  );
  ok(ssh.wrapCommand({}, 'raw') === 'raw', '没配 remoteShell 就原样传');

  let threw = '';
  try {
    ssh.wrapCommand({ remoteShell: 'b', remoteShellKind: 'cmd' }, 'echo "x"');
  } catch (e) {
    threw = e.message;
  }
  ok(/双引号/.test(threw), 'cmd 远端拒绝含双引号的命令（不猜 cmd 的转义规则）', threw);

  const a1 = ssh.baseArgs({ host: 'h', user: 'u', port: 2222, key: '/k' });
  ok(a1.includes('-p') && a1.includes('2222'), 'baseArgs 非 22 端口才加 -p');
  ok(a1.includes('-i') && a1.includes('/k'), 'baseArgs 配了 key 才加 -i');
  ok(a1[a1.length - 1] === 'u@h', 'baseArgs 最后一项是 user@host');
  const a2 = ssh.baseArgs({ host: 'h' });
  ok(a2[a2.length - 1] === 'h', '没有 user 时目标只有 host（交给 ssh 决定用户名）');
  ok(a2.join(' ').includes('BatchMode=yes'), 'BatchMode=yes：绝不弹密码提示（脚本里没法回答）');

  // ---- 2. 坏掉的 ssh 必须被识别成坏掉 ------------------------------------
  const sysSsh = WIN ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'OpenSSH', 'ssh.exe') : '';
  if (sysSsh && fs.existsSync(sysSsh)) {
    const r = await ssh.probeSsh(sysSsh);
    ok(
      r.ok || /exit 255|没有任何输出/.test(r.why),
      '系统自带 ssh 要么可用，要么被明确判为坏掉（不是「连不上」）',
      r.ok ? r.version : r.why,
    );
  } else {
    skip('系统自带 ssh 的坏二进制判定', '这台机器上没有 System32/OpenSSH/ssh.exe');
  }

  let found = null;
  try {
    found = await ssh.findSsh();
    ok(/^OpenSSH/.test(found.version), 'findSsh 找到能用的 ssh 并报出版本', found.bin + ' ' + found.version);
  } catch (e) {
    skip('findSsh', e.message.slice(0, 120));
  }

  // ---- 3. 真连本地 sshd ---------------------------------------------------
  const cfg = localCfg();
  let local = false;
  if (found) {
    const probe = await ssh.reachable(Object.assign({}, cfg, { bin: found.bin }));
    local = probe.ok;
    if (!local) skip('本地 sshd 端到端', (probe.stderr || 'exit ' + probe.code).slice(0, 120));
  } else {
    skip('本地 sshd 端到端', '没有可用的 ssh 客户端');
  }

  if (local) {
    const c = Object.assign({}, cfg, { bin: found.bin });
    const echo = await ssh.run(c, 'echo SSH_E2E_OK');
    ok(echo.code === 0 && echo.stdout.includes('SSH_E2E_OK'), 'ssh 能跑命令并取回 stdout');

    const bad = await ssh.run(c, 'exit 7');
    ok(bad.code === 7, '远端退出码原样传回来（不是一律 0）', 'got ' + bad.code);

    const spaced = await ssh.run(c, "printf '%s' 'has space'");
    ok(spaced.stdout === 'has space', '带空格的参数不被拆开', JSON.stringify(spaced.stdout));

    const big = path.join(TMP, 'upload.bin');
    const payload = crypto.randomBytes(180000);
    fs.writeFileSync(big, payload);
    const remotePath = '/tmp/ap-ssh-test-' + process.pid + '.bin';
    const up = await ssh.upload(c, big, remotePath);
    ok(up.ok && up.bytes === 180000, 'ssh 上传 180KB 且字节数对得上', JSON.stringify({ ok: up.ok, bytes: up.bytes, err: up.error }));
    const localSha = crypto.createHash('sha256').update(payload).digest('hex');
    ok(up.sha256 === localSha && up.remoteSha === localSha, '远端自己算的 sha256 与本地一致');
    await ssh.run(c, 'rm -f ' + remotePath);

    const dead = await ssh.health(c, { port: 1 });
    ok(
      dead.ok === false && /curl|connect|refused/i.test(String(dead.error)),
      'health 打不通时报 curl 的原文，不是静默成功',
      String(dead.error).slice(0, 80),
    );
  }

  // ---- 4. 通道选择 --------------------------------------------------------
  const baseEnv = Object.assign({}, process.env, {
    DSH_NODES_FILE: path.join(TMP, 'no-nodes.json'),
    GW_URL: 'http://127.0.0.1:1',
    GW_TOKEN: 'x',
  });
  delete baseEnv.DSH_SSH_HOST;

  const forced = await push(['--ssh', '--no-swap'], baseEnv);
  ok(forced.code === 1, '--ssh 但没有 ssh 配置：直接失败而不是偷偷退回执行口', 'exit ' + forced.code);
  ok(/没有 ssh 配置/.test(forced.out), '--ssh 失败时说清缺什么', forced.out.trim().split(/\r?\n/).slice(-1)[0].slice(0, 120));

  const seen = { upload: 0, exec: 0 };
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url === '/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (String(req.url).startsWith('/upload')) {
        seen.upload += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bytes: body.length, sha256: 'a'.repeat(64) }));
        return;
      }
      if (req.url === '/exec') {
        seen.exec += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ exit: 0, stdout: 'UNPACKED core nodes protocol', stderr: '' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const wireEnv = Object.assign({}, baseEnv, { DSH_WIRE_URL: 'http://127.0.0.1:' + stub.address().port });
  const auto = await push(['--http', '--no-swap'], wireEnv, 120000);
  ok(auto.code === 0, '执行口通道 --no-swap 走完（桩服务器）', auto.out.trim().split(/\r?\n/).slice(-1)[0].slice(0, 140));
  ok(seen.upload === 1 && seen.exec === 1, '执行口通道调用了 /upload 与 /exec 各一次', JSON.stringify(seen));
  ok(/UNPACKED core nodes protocol/.test(auto.out), '解包输出被原样打印出来');
  ok(/通道 执行口 /.test(auto.out), '打印了用的是哪条通道');
  /**
   * 打包产物必须落在仓库外：GNU tar 在被归档的目录里写输出文件会报
   * "file changed as we read it" 并 exit 1 —— Windows 的 bsdtar 容忍，CI 的 tar 不容忍。
   */
  const strays = fs.readdirSync(REPO).filter((f) => /\.tgz$/.test(f));
  ok(strays.length === 0, '打包产物不落在仓库里', JSON.stringify(strays));
  const leftInParent = fs
    .readdirSync(path.dirname(REPO))
    .filter((f) => /\.(agent-platform|agent-platform-public)-push-\d+\.tgz$/.test(f));
  ok(leftInParent.length === 0, '临时包用完就删', JSON.stringify(leftInParent));
  stub.close();

  // 令牌不对时必须说「鉴权」，不能说「连不上」——否则人会去查网线
  const deny = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"ok":false,"error":"unauthorized"}');
    });
  });
  await new Promise((r) => deny.listen(0, '127.0.0.1', r));
  const denied = await push(['--http', '--no-swap'], Object.assign({}, baseEnv, { DSH_WIRE_URL: 'http://127.0.0.1:' + deny.address().port }), 120000);
  ok(denied.code === 1, '执行口回 401 → 部署失败（不是「看着成功」）', 'exit ' + denied.code);
  ok(/鉴权/.test(denied.out) && /401/.test(denied.out), '401 被报成鉴权问题', String(denied.out.split(/\r?\n/).find((l) => /鉴权/.test(l)) || '').slice(0, 140));
  ok(!/连不上/.test(denied.out), '401 不许说成「连不上」', String(denied.out.split(/\r?\n/).filter((l) => /连不上/.test(l)).join('|')).slice(0, 140));
  deny.close();

  const lie = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/ping') {
        res.writeHead(200);
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bytes: 1, sha256: 'a'.repeat(64) }));
    });
  });
  await new Promise((r) => lie.listen(0, '127.0.0.1', r));
  const lied = await push(['--http', '--no-swap'], Object.assign({}, baseEnv, { DSH_WIRE_URL: 'http://127.0.0.1:' + lie.address().port }), 120000);
  ok(lied.code === 1, '上传字节数不符 → 部署失败（不是「看着成功」）', 'exit ' + lied.code);
  lie.close();

  // ---- 5. 真部署：ssh 把整棵树送到远端目录 -------------------------------
  if (local) {
    const target = '/tmp/ap-deploy-' + process.pid;
    const c = Object.assign({}, cfg, { bin: found.bin });
    await ssh.run(c, 'rm -rf ' + target);
    const sshEnv = Object.assign({}, process.env, {
      DSH_NODES_FILE: path.join(TMP, 'ssh-nodes.json'),
      DSH_SSH_HOST: cfg.host,
      DSH_SSH_USER: cfg.user,
      DSH_SSH_PORT: String(cfg.port),
      DSH_SSH_KEY: cfg.key,
      DSH_SSH_REMOTE_SHELL: cfg.remoteShell,
      DSH_SSH_SHELL_KIND: cfg.remoteShellKind,
      DSH_SSH_BIN: found.bin,
      DSH_MAC_REPO: target,
      GW_URL: 'http://127.0.0.1:1',
      GW_TOKEN: 'x',
    });
    const pushed = await push(['--ssh', '--no-swap'], sshEnv, 180000);
    ok(pushed.code === 0, 'ssh 通道真部署（--no-swap）成功', pushed.out.trim().split(/\r?\n/).slice(-1)[0].slice(0, 160));
    ok(/通道 ssh /.test(pushed.out), 'ssh 通道被选中并打印版本与目标', String(pushed.out.split(/\r?\n/)[0]).slice(0, 120));
    const listing = await ssh.run(c, 'ls ' + target);
    ok(/package.json/.test(listing.stdout) && /core/.test(listing.stdout), 'ssh 部署后远端目录里真有代码', listing.stdout.trim().split(/\s+/).slice(0, 8).join(' '));
    await ssh.run(c, 'rm -rf ' + target);
  } else {
    skip('ssh 真部署（打包→上传→解包）', '本地没有可登录的 sshd');
  }

  // ---- 6. install.sh 的放行名单：重跑不许悄悄收回本机 --------------------
  // 这条不连 ssh：它挡的是「昨天能连、今天突然 403」——加白名单那次重装之后，
  // 再跑一次 install.sh（比如改令牌）就把放行范围收回 127.0.0.1，而人不会想到
  // 是重装改的。macOS 才能真跑，所以这里钉源码形状：三级来源 + 打出来源。
  const install = fs.readFileSync(path.join(REPO, 'deploy', 'mac', 'install.sh'), 'utf8');
  ok(/prev_env\(\)\s*\{/.test(install), 'install.sh 有读回 plist 现值的 helper');
  ok(install.indexOf('plutil -extract "EnvironmentVariables.$key" raw') >= 0, 'helper 用 plutil 读已装 plist');
  for (const key of ['GATEWAY_ALLOW', 'WIRE_ALLOW']) {
    const want = key + '=$' + '{DSH_' + key + ':-$' + '(prev_env DSH_' + key + ')}';
    ok(install.indexOf(want) >= 0, key + ' 先看环境变量，再沿用已装 plist', ' 缺失: ' + want);
    ok(!new RegExp('DSH_' + key + ':-\\s*127\\.0\\.0\\.1').test(install), key + ' 不再把 127.0.0.1 当默认值（重跑会把放行收回本机）');
  }
  ok(install.indexOf('ALLOW_FROM="环境变量"') >= 0 && install.indexOf('ALLOW_FROM="沿用已装 plist"') >= 0 && install.indexOf('ALLOW_FROM="默认（只本机）"') >= 0, '来源分三种写清楚');
  ok(install.indexOf('say "allow') >= 0 && install.indexOf('（$ALLOW_FROM）') >= 0, '启动输出里带着来源，人一眼能看出是沿用还是新设');
  // ---- 7. 传输加密：zsh 不做单词切分，别用 ${X:+...} 拼参数 -------------
  // 挡的是实际踩到的：install.sh 用 ${DSH_TLS_SAN:+--san "$DSH_TLS_SAN"} 传 SAN，
  // zsh 不切词 → 整串变成一个参数 → certs.mjs 报「未知选项 --san DNS:...」，
  // 看起来像 certs.mjs 的解析坏了；bash 里同一行是对的。
  const certs = fs.readFileSync(path.join(REPO, 'deploy', 'certs.mjs'), 'utf8');
  const badSplit = /\$\{[A-Za-z_][A-Za-z0-9_]*:\+[^}]*"/;
  ok(!badSplit.test(install), 'install.sh 不把 --san 与取值拼成一个参数（zsh 不切词）', (install.match(badSplit) || [])[0]);
  ok(install.indexOf('gen_certs') >= 0 && install.indexOf('gen_certs "${DSH_TLS_SAN:-}"') >= 0, '额外 SAN 走函数里的两条分支，而不是靠展开切词');
  ok(certs.indexOf('process.env.DSH_TLS_SAN') >= 0, 'certs.mjs 也认 DSH_TLS_SAN 环境变量（两个入口都留着）');
  ok(certs.indexOf("if (!/\\.local$/i.test(host)) names.push(host + '.local')") >= 0, 'hostname 已经是 foo.local 时不再补成 foo.local.local');
  ok(ssh.target({ host: 'you@mac-mini', user: 'you' }) === 'you@mac-mini', 'DSH_SSH_HOST 自带 user@ 时不再拼成 you@you@（那会报 Permission denied，看不出是拼坏了）');
  ok(ssh.target({ host: 'mac-mini', user: 'you' }) === 'you@mac-mini', '常规写法仍然是 user@host');
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('');
  if (fails.length) {
    console.log('ssh: ' + fails.length + ' 条失败 / ' + pass + ' 条通过' + (skipped ? ' / ' + skipped + ' 条跳过' : ''));
    for (const f of fails) console.log('  - ' + f);
    process.exit(1);
  }
  console.log('ssh: ' + pass + ' assertions hold' + (skipped ? '（' + skipped + ' 条跳过：本地没有可登录的 sshd）' : ''));
}

main().catch((e) => {
  console.error('!! ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
