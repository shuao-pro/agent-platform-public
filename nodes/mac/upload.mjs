/**
 * 部署上传：把控制面推来的文件落到节点磁盘。
 *
 * 为什么单独一层：执行口本来就能跑任意 shell，所以「上传」并不提权；
 * 真正需要小心的是**写到哪**——白名单如果写成前缀字符串比较，
 * `~/AgentPlatform2` 会被 `~/AgentPlatform` 放行。这里只做两件事，
 * 两件都必须可单独测：路径判定（纯函数）与流式落盘（先写 .part 再改名）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../../core/http.mjs';

/** abs 是否落在 roots 里某个根目录**之下**（不是字符串前缀相同）。 */
export function uploadAllowed(abs, roots) {
  if (typeof abs !== 'string' || !path.isAbsolute(abs)) return false;
  const real = path.resolve(abs);
  return roots.some((root) => {
    const r = path.resolve(root);
    if (real === r) return true;
    return real.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  });
}

/**
 * 把请求体流式写进 abs。
 * 中途失败会删掉 .part，不会留下半截文件让下一次部署读到坏包。
 * 返回 { bytes, sha256 }。
 */
export function receiveFile(req, abs, max) {
  return new Promise((resolve, reject) => {
    const part = abs + '.part';
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let fd = null;
    let settled = false;
    fs.mkdirSync(path.dirname(abs), { recursive: true });

    // 用同步 fd 而不是 createWriteStream：413 这条路上必须在把响应发出去之前
    // 就已经关掉句柄并删掉 .part，而 Windows 上 destroy() 只是排队关 fd，
    // 紧跟其后的 unlink 会 EBUSY —— 半截文件就留在那儿了（macOS 上看不出来）。
    const cleanup = () => {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* 已经关了 */
        }
        fd = null;
      }
      try {
        fs.unlinkSync(part);
      } catch {
        /* 本来就没建出来，或者已经删了 */
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > max) {
        // 停下读取但不要立刻 destroy：destroy 会在 413 发出前把连接砍掉，
        // 客户端只会看到 `fetch failed` 而不是 `file_too_large`。
        req.pause();
        fail(new HttpError(413, { error: 'file_too_large', limit: max }));
        return;
      }
      hash.update(chunk);
      try {
        if (fd === null) fd = fs.openSync(part, 'w');
        fs.writeSync(fd, chunk);
      } catch (e) {
        fail(e);
      }
    });

    req.on('aborted', () => fail(new HttpError(400, { error: 'upload_aborted', bytes })));
    req.on('error', (e) => fail(e));
    req.on('end', () => {
      if (settled) return;
      if (bytes > max) {
        fail(new HttpError(413, { error: 'file_too_large', limit: max }));
        return;
      }
      try {
        if (fd !== null) {
          fs.closeSync(fd);
          fd = null;
        }
        fs.renameSync(part, abs);
      } catch (e) {
        fail(e);
        return;
      }
      settled = true;
      resolve({ bytes, sha256: hash.digest('hex') });
    });
  });
}
