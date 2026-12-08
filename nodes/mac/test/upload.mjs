#!/usr/bin/env node
/**
 * 部署上传回归：路径白名单、流式落盘、大小上限、鉴权。
 *
 *   node nodes/mac/test/upload.mjs
 *
 * 这几条都属于「错了也不会报错，只会在某次部署时把文件写到不该写的地方」：
 * 前缀比较放过 ~/AgentPlatform2、半截文件被当成完整包、无限大的 body。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { uploadAllowed } from '../upload.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(HERE, '..', 'agent.mjs');
const TOKEN = 'tok-upload-test';
let pass = 0;

function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass++;
      console.log('ok    ' + name);
    })
    .catch((err) => {
      console.log('FAIL  ' + name + ' — ' + (err && err.message));
      throw err;
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 纯函数：白名单 --------------------------------------------------------
const home = path.join(os.tmpdir(), 'dsh-upload-home');
const roots = [home];

await ok('白名单：根目录下的文件允许', () => {
  assert.equal(uploadAllowed(path.join(home, 'app', 'x.tgz'), roots), true);
});

await ok('白名单：同名兄弟目录不放行（前缀比较的经典漏洞）', () => {
  assert.equal(uploadAllowed(home + '2/x.tgz', roots), false);
});

await ok('白名单：.. 跳出去不放行', () => {
  assert.equal(uploadAllowed(path.join(home, '..', 'etc', 'passwd'), roots), false);
});

await ok('白名单：相对路径不放行', () => {
  assert.equal(uploadAllowed('app/x.tgz', roots), false);
});

// ---- 端到端：真起一个节点，走 HTTP ----------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upload-'));
const api = 8931;
const wire = 8932;
const cmd = 8933;
const child = spawn(process.execPath, [AGENT], {
  env: {
    ...process.env,
    DSH_AGENT_HOME: dir,
    DSH_GATEWAY_PORT: String(api),
    DSH_WIRE_PORT: String(wire),
    DSH_CMD_PORT: String(cmd),
    DSH_GATEWAY_ALLOW: '127.0.0.1',
    DSH_WIRE_ALLOW: '127.0.0.1',
    DSH_GATEWAY_TOKEN: TOKEN,
    DSH_BRIDGE_TOKEN: TOKEN,
    DSH_UPLOAD_MAX: '1024',
    DSH_NODE_ID: 'upload-test',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childErr = '';
child.stderr.on('data', (c) => {
  childErr += c;
});
child.stdout.resume();

async function waitUp(maxMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    try {
      const r = await fetch('http://127.0.0.1:' + wire + '/ping');
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  return false;
}

function upload(p, buf, { token = TOKEN } = {}) {
  const headers = { 'Content-Length': String(buf.length), 'Content-Type': 'application/octet-stream' };
  if (token) {
    headers['X-DSH-Token'] = token;
    headers.Authorization = 'Bearer ' + token;
  }
  return fetch('http://127.0.0.1:' + wire + '/upload?path=' + encodeURIComponent(p), {
    method: 'POST',
    headers,
    body: buf,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
}

try {
  const up = await waitUp();
  if (!up) throw new Error('节点没起来：' + childErr.slice(-300));

  await ok('上传：字节数、sha256 与磁盘内容一致', async () => {
    const buf = Buffer.from('hello upload ' + Date.now());
    const dest = path.join(dir, 'incoming', 'pkg.tgz');
    const r = await upload(dest, buf);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.bytes, buf.length);
    assert.equal(fs.readFileSync(dest).toString(), buf.toString());
    assert.match(r.json.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(dest + '.part'), false);
  });

  await ok('上传：白名单外的路径 403，且没有写出文件', async () => {
    // 不能用「临时目录的兄弟目录」当反例：Linux 上 /tmp 本身就在白名单里，
    // 兄弟目录仍然合法（CI 上就是这么红的）。要用文件系统根下的路径。
    const dest = path.join(path.parse(dir).root, 'dsh-not-allowed-' + Date.now(), 'evil.tgz');
    const r = await upload(dest, Buffer.from('nope'));
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'path_not_allowed');
    assert.equal(fs.existsSync(dest), false);
  });

  await ok('上传：无令牌 401', async () => {
    const r = await upload(path.join(dir, 'x.tgz'), Buffer.from('x'), { token: null });
    assert.equal(r.status, 401);
  });

  await ok('上传：超过上限 413，且不留 .part', async () => {
    const dest = path.join(dir, 'big.bin');
    const r = await upload(dest, Buffer.alloc(4096, 7));
    assert.equal(r.status, 413, JSON.stringify(r.json));
    assert.equal(r.json.error, 'file_too_large');
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(dest + '.part'), false);
  });
} finally {
  child.kill('SIGKILL');
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* 临时目录清不掉不算失败 */
  }
}

console.log('');
console.log('upload: ' + pass + '/8 assertions passed');
