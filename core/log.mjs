/**
 * 结构化日志：一行一个 JSON，便于 grep / jq / 采集。
 *
 * launchd 的 StandardErrorPath 收集的就是这些行。人类可读性靠 jq，
 * 不靠缩进——机器可读优先，因为排障时几乎总是在自动筛查。
 */

const START = Date.now();

function render(level, tag, msg, fields) {
  const rec = {
    ts: new Date().toISOString(),
    up: Math.round((Date.now() - START) / 1000),
    level,
    tag,
    msg,
  };
  if (fields && typeof fields === 'object') {
    for (const k of Object.keys(fields)) rec[k] = fields[k];
  }
  try {
    return JSON.stringify(rec) + '\n';
  } catch {
    return JSON.stringify({ ts: rec.ts, level, tag, msg: String(msg) }) + '\n';
  }
}

export function createLogger(tag, opts = {}) {
  const out = opts.stream || process.stderr;
  const write = (level, msg, fields) => {
    try {
      out.write(render(level, tag, msg, fields));
    } catch {
      /* 日志写失败不能拖垮服务 */
    }
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (sub) => createLogger(tag + '.' + sub, opts),
  };
}
