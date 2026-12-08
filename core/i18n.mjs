/**
 * 语言层：文案就地写成 t(中文, English)。
 *
 * 为什么不做「词条表 + key」：keyed catalog 会在运行时漏一条、回退到中文或打出 key；
 * 把两种语言写在同一个调用点上，少写一边就是语法错误，编译期就挡住。代价是文件里多一行英文，
 * 换来的是「不存在没翻译的句子」这件事可以被保证，而不是被希望。
 *
 * 选择顺序：--lang <zh|en> > AP_LANG > LC_ALL/LC_MESSAGES/LANG > 默认 zh。
 * 子进程通过继承 AP_LANG 保持一致（bin/ap.mjs 在入口把它写回 env）。
 */
export const LANGS = ['zh', 'en'];

let current = 'zh';

export function normalizeLang(value, fallback = 'zh') {
  if (value === null || value === undefined) return fallback;
  const s = String(value).trim().toLowerCase();
  if (!s) return fallback;
  if (s.startsWith('en')) return 'en';
  if (s.startsWith('zh')) return 'zh';
  return fallback;
}

export function pickLang({ explicit = null, argv = [], env = process.env } = {}) {
  if (explicit) return normalizeLang(explicit);
  if (argv && argv.length) {
    for (let i = 0; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--lang' || a === '-L') return normalizeLang(argv[i + 1]);
      if (typeof a === 'string' && a.startsWith('--lang=')) return normalizeLang(a.slice(7));
    }
  }
  if (env && env.AP_LANG) return normalizeLang(env.AP_LANG);
  if (env) {
    for (const k of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
      if (env[k]) return normalizeLang(env[k]);
    }
  }
  return 'zh';
}

export function setLang(value) {
  current = normalizeLang(value, current);
  return current;
}

export function getLang() {
  return current;
}

export function t(zh, en) {
  return current === 'en' ? en : zh;
}

/** 把 --lang/-L/--lang=x 从参数里摘出来（不改其余参数顺序）。 */
export function stripLangArgs(argv) {
  const out = [];
  let lang = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--lang' || a === '-L') {
      lang = i + 1 < argv.length ? argv[i + 1] : null;
      i += 1;
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--lang=')) {
      lang = a.slice('--lang='.length);
      continue;
    }
    out.push(a);
  }
  return { argv: out, lang };
}
