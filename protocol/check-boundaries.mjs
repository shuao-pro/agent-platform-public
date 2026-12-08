#!/usr/bin/env node
/**
 * check-boundaries.mjs —— 职责边界的可执行断言
 *
 * boundaries.json 里每条 rule 是一个可反驳的断言：
 *   某个文件（或一组文件 / 一个目录下的每个文件）里，某个模式必须出现 / 必须不出现。
 * 跑出 FAIL 就说明有人跨层改东西了——不是风格问题，是架构在被悄悄改写。
 *
 * 用法：node protocol/check-boundaries.mjs [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const DOC = JSON.parse(fs.readFileSync(path.join(HERE, "boundaries.json"), "utf8"));

/** "a{b,c}d" -> ["abd", "acd"] */
function expand(pattern) {
  const m = pattern.match(/^(.*)\{([^}]*)\}(.*)$/);
  if (!m) return [pattern];
  return m[2].split(",").map((part) => m[1] + part.trim() + m[3]);
}

function walk(abs) {
  const out = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const child = path.join(abs, entry.name);
    if (entry.isDirectory()) out.push(...walk(child));
    else out.push(child);
  }
  return out;
}

/** 把 rule.path 展开成一组具体文件（目录递归到叶子）。 */
function targets(pattern) {
  const out = [];
  for (const rel of expand(pattern)) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) { out.push({ rel, missing: true }); continue; }
    if (fs.statSync(abs).isDirectory()) {
      for (const child of walk(abs)) {
        out.push({ rel: path.relative(ROOT, child).split(path.sep).join("/"), abs: child });
      }
    } else {
      out.push({ rel, abs });
    }
  }
  return out;
}

/**
 * 规则的 path 只能列「范围」，有些规则真正想说的是「只有某一个文件可以这么做」
 * （比如只有 core/nodes.mjs 能解析 ssh 配置）。用 except 列出被允许的那几个，
 * 它们会被计成 PASS 而不是被漏掉 —— 「允许」和「没扫到」不是一回事。
 */
const results = [];
for (const rule of DOC.rules) {
  const except = new Set(rule.except || []);
  for (const t of targets(rule.path)) {
    if (except.has(t.rel)) {
      results.push({ rule: rule.id, file: t.rel, status: "PASS", note: rule.claim + " (allowed by except)" });
      continue;
    }
    if (t.missing) {
      results.push({ rule: rule.id, file: t.rel, status: "SKIP", note: "file not found" });
      continue;
    }
    const lines = fs.readFileSync(t.abs, "utf8").split(/\r?\n/);
    const re = new RegExp(rule.pattern);
    const hits = [];
    lines.forEach((line, i) => {
      if (re.test(line)) hits.push({ line: i + 1, text: line.trim().slice(0, 120) });
    });
    if (rule.must === "absent" && hits.length > 0) {
      results.push({ rule: rule.id, file: t.rel, status: "FAIL", note: rule.claim, hits });
    } else if (rule.must === "present" && hits.length === 0) {
      results.push({ rule: rule.id, file: t.rel, status: "FAIL", note: rule.claim + " (pattern missing)" });
    } else {
      results.push({ rule: rule.id, file: t.rel, status: "PASS", note: rule.claim });
    }
  }
}

const failed = results.filter((r) => r.status === "FAIL");
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
} else {
  for (const r of results) {
    console.log(r.status.padEnd(5) + r.rule.padEnd(4) + r.file.padEnd(36) + r.note);
    for (const h of r.hits || []) console.log("      L" + h.line + ": " + h.text);
  }
  console.log("");
  console.log(failed.length === 0
    ? "boundaries: " + results.filter((r) => r.status === "PASS").length + " assertions hold"
    : "boundaries: " + failed.length + " violation(s) — 有代码跨了层");
}
process.exitCode = failed.length === 0 ? 0 : 1;
