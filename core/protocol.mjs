/**
 * 协议层加载器。
 *
 * 节点与编排器都从同一个目录加载语义实现；缺失时**降级不中断**——
 * 协议层是规则来源，不是启动前置条件，起不来比少一层校验更糟。
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadProtocol(dir) {
  const entry = path.join(dir, 'semantic.mjs');
  try {
    const mod = await import(pathToFileURL(entry).href);
    return { ok: true, dir, mod, version: mod.PROTOCOL_VERSION || 'unknown' };
  } catch (err) {
    return { ok: false, dir, entry, error: String((err && err.message) || err), version: 'unavailable' };
  }
}
