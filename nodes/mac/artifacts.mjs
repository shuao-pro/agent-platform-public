/**
 * 产物快照。
 *
 * 任务结束时扫一次 cwd，把「本次新产生或改过的文件」记进台账；内容不存库，
 * 等控制面 GET /get_artifact 时才读盘（8 MB 上限）。这样台账很小，
 * 大文件也不会把 SQLite 撑坏。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { now } from './store.mjs';

export const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
export const MAX_ARTIFACT_FILES = 400;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.mypy_cache', '.pytest_cache', 'Library']);

export function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return { buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

/** 深度优先遍历，跳过依赖目录与隐藏项；命中即停止增长，不扫整棵树。 */
export function snapshotArtifacts(store, taskId, root, sinceTs) {
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  const found = [];
  const stack = [root];
  while (stack.length && found.length < MAX_ARTIFACT_FILES) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (found.length >= MAX_ARTIFACT_FILES) break;
      if (entry.name.startsWith('.')) continue;
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(absPath);
        continue;
      }
      if (!entry.isFile()) continue;
      let st;
      try {
        st = fs.statSync(absPath);
      } catch {
        continue;
      }
      if (st.mtimeMs / 1000 < sinceTs - 1) continue;
      if (st.size > MAX_ARTIFACT_BYTES) continue;
      try {
        const { sha256 } = sha256File(absPath);
        found.push({
          task_id: taskId,
          path: path.relative(root, absPath),
          abs_path: absPath,
          size: st.size,
          sha256,
          mtime: st.mtimeMs / 1000,
          captured_at: now(),
        });
      } catch {
        /* 读不到就跳过，不让一个坏文件毁掉整次扫描 */
      }
    }
  }
  if (found.length) {
    store.putArtifacts(found);
    store.emit(taskId, 'task.artifacts', { count: found.length, paths: found.slice(0, 20).map((f) => f.path) });
  }
  return found;
}
