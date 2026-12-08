/**
 * 命令行参数解析。
 *
 * 约定：--flag 后面紧跟非 -- 开头的值就当作它的值，否则视为布尔真；
 * 也支持 --flag=value。位置参数按出现顺序留在 positional 里。
 */

/**
 * @param {string[]} argv
 * @param {{values?: string[]}} [opts] values 里点名的是「取值开关」：
 *   只有它们会把后面那个裸词吃掉。不点名时保持旧行为（--flag 后面跟裸词就当取值）——
 *   老脚本依赖这个，但纯布尔开关后面跟位置参数时会被吃错（ap start --no-run demo
 *   曾把 demo 当成 --no-run 的值，于是「起服务并跑 demo」变成了「只读且不跑」）。
 */
export function parseArgs(argv, opts = {}) {
  const positional = [];
  const flags = new Map();
  const takesValue = Array.isArray(opts.values) ? new Set(opts.values) : null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (typeof a === 'string' && a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        flags.set(a.slice(2, eq), a.slice(eq + 1));
        continue;
      }
      const name = a.slice(2);
      const next = argv[i + 1];
      const wants = takesValue ? takesValue.has(name) : true;
      if (wants && next !== undefined && !String(next).startsWith('--')) {
        flags.set(name, next);
        i += 1;
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(a);
    }
  }
  return {
    positional,
    flags,
    has: (name) => flags.has(name),
    get: (name, def) => (flags.has(name) ? flags.get(name) : def),
    num: (name, def) => {
      const v = flags.get(name);
      if (v === undefined || v === true) return def;
      const n = Number(v);
      return Number.isFinite(n) ? n : def;
    },
  };
}
