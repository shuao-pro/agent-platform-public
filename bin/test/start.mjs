#!/usr/bin/env node
/**
 * 一键启动器自己的测试：只验「这一层」——选端口、是否真的等到了服务、
 * 计划名解析、退出码，以及它没有越界（不 spawn 编排器、不碰 ACP）。
 * 起服务的那几条用例一律绑临时端口，跑完把端口还回去。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));
const START = path.join(REPO, 'bin', 'start.mjs');

const MAX_MS = 20000;

/**
 * 跑一次启动器。
 *
 * 为什么每条都记时间并设上限：命令「干完活了但进程不退出」在输出上是看不出来的，
 * 只会表现成 execFileSync 60 秒超时被杀（退出码变成 -1），于是前几条用例成了假通过、
 * 后几条莫名其妙失败。CI 上就这么红过一次 —— 一个探活请求的 socket 活到了全局
 * 60 秒超时。所以这里钉「几秒内必须退出」，而不是只钉输出形状。
 */
function start(args, opts) {
  const o = opts || {};
  const t0 = Date.now();
  let r;
  try {
    const stdout = execFileSync(process.execPath, [START, ...args], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: MAX_MS + 40000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, o.env || {}),
    });
    r = { code: 0, stdout, stderr: '' };
  } catch (err) {
    r = {
      code: typeof err.status === 'number' ? err.status : -1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
  r.ms = Date.now() - t0;
  if (r.ms > MAX_MS) {
    throw new Error('命令跑了 ' + r.ms + 'ms（上限 ' + MAX_MS + 'ms）：有句柄没释放');
  }
  return r;
}

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + String((err && err.message) || err).split('\n')[0]);
    process.exitCode = 1;
  }
}

/** 只 bind 不 listen，拿到一个当前空闲的端口。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 占住「一段连续的空闲端口」，返回 { base, ports, close }。
 *
 * 为什么不是「先探一个空闲端口再往后占 21 个」：base+20 很可能正被别的进程用着，
 * 那样整段就占不下来（本地真踩过：EADDRINUSE 127.0.0.1:4183）。所以这里是
 * 从一段随机起点试着连续绑，绑不上就把已经绑上的全数关掉、换个起点重来。
 */
async function holdBlock(count) {
  const listen = (port) => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const base = 20000 + Math.floor(Math.random() * 35000);
    const servers = [];
    let broke = false;
    for (let i = 0; i < count; i += 1) {
      try {
        servers.push(await listen(base + i));
      } catch {
        broke = true;
        break;
      }
    }
    if (!broke) {
      return {
        base,
        ports: servers.map((s) => s.address().port),
        close: () => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
      };
    }
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  }
  throw new Error('找不到连续 ' + count + ' 个空闲端口');
}

function waitFor(fn, ms, what) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      let v;
      try {
        v = await fn();
      } catch {
        v = null;
      }
      if (v) return resolve(v);
      if (Date.now() - t0 > ms) return reject(new Error('timed out waiting for ' + what));
      setTimeout(tick, 100);
    };
    tick();
  });
}

const CJK = /[\u3400-\u9fff\u3000-\u303f\uff08\uff09\uff0c]/;

await ok('--help 退出码 0 且讲清用法', async () => {
  const r = start(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /bin\/start\.mjs/);
  assert.match(r.stdout, /--no-open/);
  assert.match(r.stdout, /--check/);
});

await ok('-h 与 --help 是同一份输出', async () => {
  assert.equal(start(['-h']).stdout, start(['--help']).stdout);
});

await ok('--lang en 的帮助里没有中文', async () => {
  const r = start(['--lang', 'en', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /start the console/i);
  assert.doesNotMatch(r.stdout, CJK);
});

// 节点不可达必须是「快 + 一条 warn」，不能把命令吊住。
// 192.0.2.1 是 TEST-NET-1，永远不可路由：连接不是被拒绝而是一直挂着，
// 正好复现 CI runner 上看不到局域网节点的那种情况（本地看不出来，因为节点就在旁边）。
const BLACKHOLE = { GW_URL: 'http://192.0.2.1:8800' };

await ok('--check 在节点不可达时几秒内退出，且说明节点不可达', async () => {
  const r = start(['--check', '--json'], { env: BLACKHOLE });
  const j = JSON.parse(r.stdout);
  assert.equal(r.code, 0, '节点不可达只是 warn，不挡启动');
  // 第 1 行也叫 node（版本），所以按 detail 里的地址找节点那一行。
  const node = j.rows.find((x) => /http:\/\//.test(x.detail));
  assert.ok(node, '检查表里要有节点这一行');
  assert.equal(node.level, 'warn');
  assert.ok(r.ms < 12000, '探活要有界：' + r.ms + 'ms');
});

await ok('--check --json 四行结构齐全', async () => {
  const r = start(['--check', '--json']);
  const j = JSON.parse(r.stdout);
  assert.equal(typeof j.ok, 'boolean');
  assert.equal(typeof j.port, 'number');
  assert.equal(typeof j.host, 'string');
  assert.equal(j.rows.length, 4);
  const names = j.rows.map((x) => x.name);
  assert.equal(names.length, 4);
  for (const row of j.rows) {
    assert.ok(['ok', 'warn', 'fail'].includes(row.level), 'level: ' + row.level);
    assert.equal(typeof row.detail, 'string');
  }
  assert.equal(j.rows[0].level, 'ok', 'node 版本在这里必须够（测试本身就跑在 >=24 上）');
});

await ok('--port 不是整数就退出 2，不去碰端口', async () => {
  const r = start(['--port', 'abc', '--check']);
  assert.equal(r.code, 2);
  assert.match(r.stderr + r.stdout, /--port/);
});

await ok('--port 超范围退出 2', async () => {
  assert.equal(start(['--port', '70000', '--check']).code, 2);
  assert.equal(start(['--port', '0', '--check']).code, 2);
});

await ok('端口被占用：往后找一个，并说清谁占着', async () => {
  const held = await holdBlock(2);
  const base = held.base;
  try {
    const r = start(['--check', '--json', '--port', String(base)]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.requested, base);
    assert.equal(j.port, base + 2);
    const row = j.rows.find((x) => x.level === 'warn');
    assert.ok(row, '被占用时应该有一行 warn');
    assert.match(row.detail, new RegExp(String(base + 2)));
  } finally {
    await held.close();
  }
});

await ok('整段端口都被占：退出 1 且说清', async () => {
  const held = await holdBlock(21);
  const base = held.base;
  try {
    const r = start(['--check', '--port', String(base), '--lang', 'en']);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /all in use/);
  } finally {
    await held.close();
  }
});

await ok('计划名不存在：退出 1，列出可用计划，端口还回去', async () => {
  const port = await freePort();
  // 同样把节点指到黑洞：计划列表不能因为「节点不在」而卡到取不到。
  const r = start(['--no-open', '--port', String(port), '--lang', 'en', 'definitely-not-a-plan'], { env: Object.assign({ CONSOLE_TOKEN: '' }, BLACKHOLE) });
  assert.equal(r.code, 1);
  // 「找不到计划」是错误，走 stderr；判成功失败看退出码。
  assert.match(r.stderr, /no such plan definitely-not-a-plan/);
  assert.match(r.stderr, /available: /);
  const again = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
  assert.equal(again, true, '退出后端口必须已经释放');
});

await ok('真启动：/api/meta 能答，收到终止信号后端口释放', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [START, '--no-open', '--port', String(port), '--lang', 'en'], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { CONSOLE_TOKEN: '' }),
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
  });
  child.stderr.on('data', (d) => {
    out += d;
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  let used = port;
  try {
    // 等启动器自己说「就绪」，不要等我们的探测先成功：probe 走的是同一条 /api/meta，
    // 它先返回时六行还没打印完，断言就会读到半截输出（真踩过 —— 端口 14001 那条）。
    await waitFor(() => /Ctrl\+C to stop/.test(out), 25000, 'the launcher to print its ready block');
    const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
    assert.ok(m, '就绪块里应该有地址，实际输出：' + out.slice(0, 400));
    used = Number(m[1]);
    // 端口是 freePort() 探到再放手的，理论上就是它；万一被别的进程抢先，启动器会顺延并说明。
    assert.ok(used >= port && used < port + 20, '端口应该就是请求的那个或顺延后的：' + used);
    if (used !== port) assert.match(out, new RegExp(String(port) + ' is taken'), '顺延了就必须说清谁占着');

    const res = await fetch('http://127.0.0.1:' + used + '/api/meta');
    assert.equal(res.ok, true);
    const meta = await res.json();
    assert.equal(meta.protocol, '1.0.0');
    assert.equal(typeof meta.plan_count, 'number');

    child.kill('SIGTERM');
    const gone = await exited;
    // Windows 上没有真正的信号：child.kill 走 TerminateProcess，子进程的 SIGTERM 处理函数
    // 根本没机会跑（退出码 null + signal SIGTERM）。所以这里只钉「进程确实收了」，
    // 优雅收尾那条路走上面「计划名不存在」的用例 —— 那是 shutdown() 自己返回的退出码。
    assert.ok(gone.code === 0 || gone.signal === 'SIGTERM', '进程没有按预期结束：' + JSON.stringify(gone));
    const freed = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(used, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    assert.equal(freed, true, '退出后端口必须已经释放');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

await ok('启动器不越界：不 spawn 编排器、不碰 ACP、不拼 SSE', async () => {
  const src = fs.readFileSync(START, 'utf8');
  assert.doesNotMatch(src, /orchestrator\.mjs/);
  assert.doesNotMatch(src, /AcpSession|runAcpOnce/);
  assert.doesNotMatch(src, /text\/event-stream/);
  assert.doesNotMatch(src, /spawn\([^)]*orchestrator/);
});

console.log('');
console.log('start: ' + passed + ' assertions hold' + (process.exitCode ? '，有失败' : ''));
