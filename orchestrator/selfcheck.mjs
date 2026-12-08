#!/usr/bin/env node
/**
 * 自检：把 plans/ 下每个计划完整跑一遍，并核对预期结论。
 *
 *   node orchestrator/selfcheck.mjs            # 全部
 *   node orchestrator/selfcheck.mjs retry-demo # 只跑一个
 *
 * 期望值写在 EXPECT 里：fail-propagation 本就应该 FAILED（它验证的是
 * 「依赖失败 → 下游级联取消、无关任务照跑」），其余都应 SUCCEEDED。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME } from "../core/paths.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(RUNTIME, "build", "selfcheck.log");

const EXPECT = {
  "demo-pipeline": "SUCCEEDED",
  "retry-demo": "SUCCEEDED",
  "mixed-runtimes": "SUCCEEDED",
  "resume-demo": "SUCCEEDED",
  "fail-propagation": "FAILED",
  "hybrid-local-remote": "SUCCEEDED",
  "parallel-mixed": "SUCCEEDED",
  "auto-route": "SUCCEEDED",
  // 验收态回归：mac-fail 声明了不会出现的期望，必须在 verifying 上被判死，
  // 而不是因为「命令跑成功了」蒙混成 completed。
  "verifying-e2e": "FAILED",
};

const only = process.argv.slice(2);
const plans = (only.length ? only : Object.keys(EXPECT)).filter((p) => fs.existsSync(path.join(HERE, "plans", p + ".json")));

fs.rmSync(path.join(RUNTIME, "state"), { recursive: true, force: true });
fs.mkdirSync(path.join(RUNTIME, "build"), { recursive: true });
fs.writeFileSync(LOG, "");
const fd = fs.openSync(LOG, "a");

let failed = 0;
for (const p of plans) {
  const t0 = Date.now();
  fs.appendFileSync(LOG, "\n===== " + p + " =====\n");
  // 重定向到文件描述符：用 pipe 时任何继承了句柄的孙进程都会让 spawnSync 挂住。
  const r = spawnSync(process.execPath, [path.join(HERE, "orchestrator.mjs"), "run", path.join(HERE, "plans", p + ".json")], {
    cwd: HERE, stdio: ["ignore", fd, fd], timeout: 600000,
  });
  const text = fs.readFileSync(LOG, "utf8");
  const tail = text.split("===== " + p + " =====").pop() || "";
  // 崩了要看得见：exit 非 0 却没有 PLAN 行，说明编排器自己挂了，不是任务失败。
  const crashed = !/PLAN \S+ (SUCCEEDED|FAILED)/.test(tail) && r.status !== 0;
  const m = tail.match(/PLAN \S+ (SUCCEEDED|FAILED)/);
  const verdict = m ? m[1] : "ERROR";
  const counts = (tail.match(/\{"[^}]*\}/g) || []).pop() || "";
  const ok = verdict === (EXPECT[p] || "SUCCEEDED") && !crashed;
  if (!ok) failed++;
  console.log(
    (ok ? "PASS  " : "FAIL  ") + p.padEnd(20) + verdict.padEnd(11) +
    counts.padEnd(38) + (((Date.now() - t0) / 1000).toFixed(0) + "s").padStart(4)
  );
}
fs.closeSync(fd);

console.log(failed === 0
  ? "\nselfcheck: " + plans.length + "/" + plans.length + " plans match expectation"
  : "\nselfcheck: " + failed + " of " + plans.length + " plans differ from expectation");
if (failed) console.log("log: " + LOG);
process.exitCode = failed ? 1 : 0;
