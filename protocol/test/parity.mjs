#!/usr/bin/env node
/**
 * parity.mjs —— 规范语义器的双实现一致性测试
 *
 * 同一个 corpus 喂给 semantic.mjs 与 semantic.py，逐条比对
 * ok / normalized value / errors / warnings。任意一条不一致即退出码 1。
 * 这条测试是「改协议只改数据」这个承诺的唯一保证：两侧行为必须逐字节相同。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as S from "../semantic.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Windows 上没有 python3 这个名字（只有 python / py），CI 是 Linux 才叫 python3。
// 两边跑同一份 corpus 的前提是「能真的找到解释器」，所以这里按候选顺序试一遍，
// 而不是把 python3 写死 —— 写死的结果是 Windows 上一跑就 ENOENT，而不是测出差异。
function findPython() {
  const cands = [process.env.PYTHON_BIN, process.env.PY, "python3", "python"].filter(Boolean);
  for (const cmd of cands) {
    const r = spawnSync(cmd, ["-c", "import sys;print(sys.version_info[0]*100+sys.version_info[1])"], {
      encoding: "utf8",
    });
    if (r.status === 0) {
      const v = parseInt(String(r.stdout).trim(), 10);
      if (v >= 309) return { cmd, version: v };
    }
  }
  return null;
}

const PY_CMD = findPython();
if (!PY_CMD) {
  console.error("parity: no python >= 3.9 found (set PYTHON_BIN to its path)");
  process.exit(1);
}
const PY = PY_CMD.cmd;

const corpus = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "corpus.json"), "utf8"));

function jsSide() {
  return corpus.map((c) => {
    const r = S.parse(c.kind, c.input, { strict: c.strict !== false });
    return { name: c.name, ok: r.ok, value: r.ok ? r.value : null, errors: r.errors, warnings: r.warnings };
  });
}

function pySide() {
  const raw = execFileSync(PY, [path.join(HERE, "run_python_side.py")], { encoding: "utf8", maxBuffer: 8 << 20 });
  return JSON.parse(raw);
}

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canon(v[k]);
    return out;
  }
  if (typeof v === "number") return Object.is(v, -0) ? 0 : v;
  return v;
}

const a = jsSide();
const b = pySide();
if (a.length !== b.length) {
  console.error("corpus length mismatch: js=" + a.length + " py=" + b.length);
  process.exit(1);
}

let failed = 0;
for (let i = 0; i < a.length; i++) {
  const js = canon(a[i]);
  const py = canon(b[i]);
  if (JSON.stringify(js) === JSON.stringify(py)) {
    console.log("PASS  " + a[i].name.padEnd(26) + (js.ok ? "accepted" : "rejected(" + js.errors.length + ")"));
  } else {
    failed++;
    console.log("FAIL  " + a[i].name);
    console.log("   js: " + JSON.stringify(js));
    console.log("   py: " + JSON.stringify(py));
  }
}
console.log("");
console.log(failed === 0
  ? "parity: " + a.length + "/" + a.length + " identical across JS and Python"
  : "parity: " + failed + " mismatch(es)");

// 冷启动 $ref：必须各自在全新进程里只加载 plan，才能覆盖 schema 缓存顺序问题。
{
  const runCold = (program, file) => {
    const r = spawnSync(program, [file], { encoding: "utf8", cwd: path.dirname(HERE) });
    const line = ((r.stdout || "").trim().split("\n").pop()) || "";
    console.log((line.startsWith("REF_OK ") ? "PASS  " : "FAIL  ") + path.basename(file).padEnd(26) + line);
    return line;
  };
  const coldNode = runCold(process.execPath, path.join(HERE, "cold.mjs"));
  const coldPy = runCold(PY, path.join(HERE, "cold.py"));
  if (!coldNode.startsWith("REF_OK ") || coldNode !== coldPy) {
    console.log("cold-ref: FAILED or MISMATCH");
    failed++;
  } else {
    console.log("cold-ref: identical (" + coldNode.replace("REF_OK ", "") + ")");
  }
}
console.log(failed === 0
  ? "parity: " + (a.length + 1) + "/" + (a.length + 1) + " identical across JS and Python, cold-ref ok"
  : "parity: " + failed + " mismatch(es)");
process.exitCode = failed === 0 ? 0 : 1;
