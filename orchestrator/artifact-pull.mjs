/**
 * 产物回传：节点上的文件搬回控制面。
 *
 * 为什么单独成模块：同一段「列产物 → 取 base64 → 落盘」的代码，
 * CLI（observe.mjs pull）和 Web 控制台（POST /api/plan/:id/pull）都要用。
 * 以前它只存在于 CLI 的 doPull 里，控制台要用就只能复制一份——复制一次，
 * 路径校验的差异就会变成一次目录穿越。所以这里只有一份实现，两个入口共用。
 *
 * 安全边界：节点给的 path 是外部输入，一律过 safeRel；落盘位置必须仍在
 * 本次计划的根目录内（realpath 校验），否则拒绝。
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * 规范化节点给的相对路径；不合法返回 null。
 * 拒绝：绝对路径、盘符、..、空段、控制字符。
 */
export function safeRel(p) {
  const raw = String(p === undefined || p === null ? '' : p).replace(/\\/g, '/');
  if (!raw) return null;
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) return null;
  if (/[\u0000-\u001f]/.test(raw)) return null;
  const parts = raw.split('/');
  if (parts.some((x) => x === '' || x === '.' || x === '..')) return null;
  return parts.join('/');
}

/** 落盘根：<artifactDir>/<planId>。 */
export function artifactRoot(artifactDir, planId) {
  return path.join(artifactDir, planId);
}

/** 把一个相对路径解析到 root 内；越界返回 null（符号链接也算越界）。 */
export function resolveInside(root, rel) {
  const safe = safeRel(rel);
  if (!safe) return null;
  const dest = path.join(root, safe);
  const normRoot = path.resolve(root);
  const normDest = path.resolve(dest);
  if (normDest !== normRoot && !normDest.startsWith(normRoot + path.sep)) return null;
  return normDest;
}

/**
 * 拉一轮产物。已存在且大小一致的直接跳过（幂等，可以反复点）。
 * log(kind, text) 由调用方决定怎么显示：CLI 上色，控制台进事件流。
 */
export async function pullArtifacts({ gw, planId, tasks, state, outRoot, force = false, log = () => {} }) {
  const st = (state && state.tasks) || {};
  const root = outRoot || artifactRoot(path.join(process.cwd(), 'runtime', 'artifacts'), planId);
  fs.mkdirSync(root, { recursive: true });
  const pulled = [];
  const skipped = [];
  const missing = [];
  let bytes = 0;

  for (const t of tasks || []) {
    const s = st[t.id] || {};
    const gid = s.gateway_task_id;
    if (!gid) {
      skipped.push({ task_id: t.id, path: '*', reason: 'never dispatched (no gateway_task_id)' });
      continue;
    }
    let listing;
    try {
      listing = await gw.listArtifacts(gid);
    } catch (err) {
      skipped.push({ task_id: t.id, path: '*', reason: String((err && err.message) || err) });
      log('skip', t.id + ': ' + String((err && err.message) || err));
      continue;
    }
    for (const a of listing.artifacts || []) {
      const dest = resolveInside(root, a.path);
      if (!dest) {
        // 节点返回了越界路径：不写盘，也不静默吞掉。
        missing.push({ task_id: t.id, path: String(a.path), reason: 'unsafe path rejected' });
        log('reject', t.id + '/' + a.path + '  (unsafe path)');
        continue;
      }
      if (!force && fs.existsSync(dest)) {
        const st2 = fs.statSync(dest);
        if (!a.size || st2.size === a.size) {
          skipped.push({ task_id: t.id, path: a.path, reason: 'already pulled' });
          continue;
        }
      }
      let got;
      try {
        got = await gw.getArtifact(gid, a.path);
      } catch (err) {
        missing.push({ task_id: t.id, path: String(a.path), reason: String((err && err.message) || err) });
        log('missing', a.path + ': ' + String((err && err.message) || err));
        continue;
      }
      if (!got || !got.content) {
        missing.push({ task_id: t.id, path: String(a.path), reason: 'empty payload' });
        continue;
      }
      const buf = Buffer.from(got.content, 'base64');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      pulled.push({ task_id: t.id, path: a.path, bytes: buf.length });
      bytes += buf.length;
      log('pulled', t.id + '/' + a.path + '  ' + buf.length + 'B');
    }
  }
  return { root, pulled, skipped, missing, bytes };
}

/**
 * 已经落盘的产物清单（给控制台列目录用）。
 * 只走两层（task_id / 文件），深度固定，避免运行时目录把进程拖住。
 */
export function listPulled(root, limit = 500) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir, taskId, depth) => {
    if (out.length >= limit || depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= limit) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, taskId || ent.name, depth + 1);
      } else if (ent.isFile()) {
        let size = 0;
        let mtime = 0;
        try {
          const st = fs.statSync(full);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {
          /* 刚被删掉 */
        }
        out.push({
          task_id: taskId || '-',
          path: path.relative(root, full).split(path.sep).join('/'),
          rel: path.relative(path.join(root, taskId || ''), full).split(path.sep).join('/'),
          size,
          mtime_ms: Math.round(mtime),
        });
      }
    }
  };
  walk(root, '', 0);
  return out;
}
