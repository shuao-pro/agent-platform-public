#!/usr/bin/env node
/**
 * 语言层自己的测试。两类：
 *
 *  A. 行为：选择顺序、摘参数、t() 真的跟着语言走。
 *  B. 不变量：**源码里不许有裸露的中文**。
 *     core/i18n.mjs 的设计是「文案就地双写成 t(中文, English)」，好处是漏一边就语法错；
 *     但这条保证只在「所有中文字面量都在 t() 的实参里」时才成立——手写时总会漏一句。
 *     所以这里做静态检查：把注释抹掉、把所有 t(...) 调用整段抹掉，
 *     剩下的源码里只要还有一个汉字，就是一句英文模式下会漏出来的中文。
 *     这比「人工过一遍」可靠，也比运行起来逐个命令看输出便宜。
 *
 *  C. 端到端：ap --lang en 的输出里没有中日韩字符。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LANGS, getLang, normalizeLang, pickLang, setLang, stripLangArgs, t } from '../i18n.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(path.dirname(HERE));

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok    ' + name);
  } catch (err) {
    console.log('FAIL  ' + name + ' — ' + String((err && err.message) || err).split('\n')[0]);
    process.exitCode = 1;
  }
}

const CJK = /[\u3400-\u9fff\u3000-\u303f\uff01-\uff60]/;

// ── 静态扫描 ────────────────────────────────────────────
// 一遍字符扫描同时负责三件事：认字符串（避免把字符串里的 // 当注释、把字符串里的 ( 当括号）、
// 抹注释、找 t(...) 的区间。返回「抹掉注释与 t() 实参之后」的源码，供调用方查汉字。
export function stripForCjkScan(src) {
  const n = src.length;
  const out = src.split('');
  const blank = (a, b) => { for (let k = a; k < b && k < n; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  const spans = [];

  const skipString = (i) => {
    const q = src[i];
    let j = i + 1;
    while (j < n) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === q) return j + 1;
      if (q !== '`' && c === '\n') return j; // 未闭合，别把整份文件吃掉
      j += 1;
    }
    return n;
  };

  // 第一遍：抹注释，记录字符串区间，找 t(
  const strings = [];
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const j = skipString(i);
      strings.push([i, j]);
      i = j;
      continue;
    }
    if (c === 't' && (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1]))) {
      let k = i + 1;
      while (k < n && /\s/.test(src[k])) k += 1;
      if (src[k] === '(') {
        // 从 k 的 ( 开始配对，跳过字符串与注释
        let depth = 0;
        let m = k;
        while (m < n) {
          const d = src[m];
          if (d === '/' && src[m + 1] === '/') { const e = src.indexOf('\n', m); m = e < 0 ? n : e; continue; }
          if (d === '/' && src[m + 1] === '*') { const e = src.indexOf('*/', m + 2); m = e < 0 ? n : e + 2; continue; }
          if (d === "'" || d === '"' || d === '`') { m = skipString(m); continue; }
          if (d === '(') depth += 1;
          else if (d === ')') { depth -= 1; if (depth === 0) { m += 1; break; } }
          m += 1;
        }
        spans.push([i, m]);
        i = m;
        continue;
      }
    }
    i += 1;
  }

  for (const [a, b] of spans) blank(a, b);
  return out.join('');
}

function bareCjk(file) {
  const src = fs.readFileSync(path.join(REPO, file), 'utf8');
  const masked = stripForCjkScan(src);
  const hits = [];
  masked.split('\n').forEach((line, idx) => {
    if (CJK.test(line)) hits.push((idx + 1) + ': ' + line.trim().slice(0, 90));
  });
  return hits;
}

// ── A. 行为 ─────────────────────────────────────────────
await ok('normalizeLang 认前缀，认不出就回退', () => {
  assert.deepEqual(LANGS, ['zh', 'en']);
  assert.equal(normalizeLang('en-US'), 'en');
  assert.equal(normalizeLang('zh_CN'), 'zh');
  assert.equal(normalizeLang('EN'), 'en');
  assert.equal(normalizeLang('fr'), 'zh');
  assert.equal(normalizeLang('fr', 'en'), 'en');
  assert.equal(normalizeLang(undefined), 'zh');
});

await ok('pickLang 的优先级：显式 > 参数 > AP_LANG > 系统 locale > zh', () => {
  assert.equal(pickLang({ explicit: 'en', env: { AP_LANG: 'zh' } }), 'en');
  assert.equal(pickLang({ argv: ['--lang', 'en'], env: {} }), 'en');
  assert.equal(pickLang({ argv: ['-L', 'en'], env: {} }), 'en');
  assert.equal(pickLang({ argv: ['--lang=en'], env: {} }), 'en');
  assert.equal(pickLang({ argv: ['run', 'x'], env: { AP_LANG: 'en' } }), 'en');
  assert.equal(pickLang({ argv: [], env: { LANG: 'en_US.UTF-8' } }), 'en');
  assert.equal(pickLang({ argv: [], env: { LC_ALL: 'en_GB.UTF-8' } }), 'en');
  assert.equal(pickLang({ argv: [], env: {} }), 'zh');
});

await ok('stripLangArgs 摘掉语言开关但不打乱其余顺序', () => {
  const r = stripLangArgs(['run', 'demo', '--lang', 'en', '--state', 'x', '--reset']);
  assert.deepEqual(r.argv, ['run', 'demo', '--state', 'x', '--reset']);
  assert.equal(r.lang, 'en');
  assert.deepEqual(stripLangArgs(['--lang=en', 'plans']).argv, ['plans']);
  assert.deepEqual(stripLangArgs(['-L', 'zh', 'plans']).argv, ['plans']);
  assert.deepEqual(stripLangArgs(['plans']), { argv: ['plans'], lang: null });
});

await ok('t() 跟着 setLang 走，默认中文', () => {
  const back = getLang();
  setLang('zh');
  assert.equal(t('中文', 'English'), '中文');
  setLang('en');
  assert.equal(t('中文', 'English'), 'English');
  assert.equal(getLang(), 'en');
  setLang(back);
});

// ── B. 不变量：不许有裸露的中文 ─────────────────────────
await ok('扫描器认得出裸露的中文，也不误报注释', () => {
  assert.equal(CJK.test('  console.log("裸的中文");'), true);
  const m1 = stripForCjkScan('console.log(t("中文", "en"));\n');
  assert.equal(CJK.test(m1), false, 't() 实参应被抹掉');
  const m2 = stripForCjkScan('// 这是注释\nconst a = 1;\n');
  assert.equal(CJK.test(m2), false, '注释应被抹掉');
  const m3 = stripForCjkScan('const s = "t(中文)";\n');
  assert.equal(CJK.test(m3), true, '字符串里的 t( 不能被当成调用');
});

const FILES = ['bin/ap.mjs', 'bin/start.mjs', 'orchestrator/console/static/app.js', 'deploy/check.mjs'];
for (const f of FILES) {
  await ok('没有裸露的中文：' + f, () => {
    const hits = bareCjk(f);
    assert.deepEqual(hits, [], '这些行的中文不在 t() 里： ' + hits.join(' | '));
  });
}

// ── C. 端到端：ap --lang en 一个汉字都不许有 ──────────────
// doctor 在干净检出里可能因为「找不到节点 / 端口被占」之类返回非 0 —— 那和语言无关。
// 这里钉的是「英文模式下没有一个汉字」，所以只看输出，不把退出码当断言。
function apEn(args) {
  const r = spawnSync(process.execPath, [path.join(REPO, 'bin', 'ap.mjs'), '--lang', 'en', ...args], {
    cwd: REPO, encoding: 'utf8', timeout: 120000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  assert.ok(out.trim().length > 0, 'ap --lang en ' + args.join(' ') + ' 没有输出');
  return out;
}

for (const [name, args] of [
  ['help', ['help']],
  ['help run', ['help', 'run']],
  ['plans', ['plans']],
  ['version', ['version']],
  ['agents', ['agents']],
  ['nodes', ['nodes']],
  ['doctor', ['doctor']],
]) {
  await ok('ap --lang en ' + name + ' 输出无中文', () => {
    const out = apEn(args);
    const bad = out.split('\n').filter((l) => CJK.test(l));
    assert.deepEqual(bad, [], '中文残留： ' + bad.join(' | '));
  });
}

await ok('AP_LANG=en 与 --lang en 等效', () => {
  const a = execFileSync(process.execPath, [path.join(REPO, 'bin', 'ap.mjs'), 'plans'], {
    cwd: REPO, encoding: 'utf8', timeout: 120000, env: { ...process.env, AP_LANG: 'en' },
  });
  assert.equal(a, apEn(['plans']));
});

await ok('默认（不给语言）仍然是中文', () => {
  const out = execFileSync(process.execPath, [path.join(REPO, 'bin', 'ap.mjs'), 'plans'], {
    cwd: REPO, encoding: 'utf8', timeout: 120000, env: { ...process.env, AP_LANG: '', LANG: '' },
  });
  assert.ok(CJK.test(out), '默认应输出中文：' + out.slice(0, 120));
});

console.log('');
if (process.exitCode) console.log('i18n: ' + passed + ' assertions hold, 有失败');
else console.log('i18n: ' + passed + ' assertions hold');
