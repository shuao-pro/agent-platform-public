#!/usr/bin/env node
/**
 * 端到端健康检查（在 Windows 控制面执行）。
 *
 *   node deploy/check.mjs
 *   GW_URL=http://192.168.1.2:8800 GW_TOKEN=xxx node deploy/check.mjs
 *
 * 覆盖四层：本机 LLM 桥 → 执行节点 API → 直连执行通道 → 协议一致性。
 * 任一项失败即以非零码退出，可挂进 CI。
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getLang, pickLang, setLang, stripLangArgs, t } from "../core/i18n.mjs";

// 语言：--lang/-L 或 AP_LANG（ap deploy check 会把 AP_LANG 传下来）。
const LANG_PICK = stripLangArgs(process.argv.slice(2));
setLang(pickLang({ explicit: LANG_PICK.lang, argv: LANG_PICK.argv }));
process.env.AP_LANG = getLang();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const GW_URL = process.env.GW_URL || "http://127.0.0.1:8800";
const GW_TOKEN = process.env.GW_TOKEN || "";
const LOCAL_LLM = process.env.LOCAL_LLM_URL || "http://127.0.0.1:8899";
const WIRE = process.env.WIRE_URL || "http://127.0.0.1:8767";
const BRIDGE_TOKEN = process.env.DSH_BRIDGE_TOKEN || "";

// 凭据没有默认值：仓库里不留令牌，部署时从环境变量给。
// 不设就直接说清楚，比让人对着一串 401 猜快得多。
if (!GW_TOKEN) {
  console.error(t(
    "需要 GW_TOKEN（执行节点的网关令牌）：GW_TOKEN=<令牌> node deploy/check.mjs",
    "GW_TOKEN is required (the execution node's gateway token): GW_TOKEN=<token> node deploy/check.mjs",
  ));
  process.exit(2);
}

let failed = 0;
function line(ok, name, detail) {
  if (!ok) failed++;
  console.log((ok ? "PASS " : "FAIL ") + name.padEnd(28) + (detail ?? ""));
}

function req(url, { headers = {}, timeout = 8000, method = "GET", body = null } = {}) {
  const u = new URL(url);
  const mod = u.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    // gateway 用 Content-Length 读 body；不显式给长度时会走 chunked，导致 Python 侧读到空体。
    const hdrs = body ? { ...headers, "Content-Length": Buffer.byteLength(body) } : headers;
    const r = mod.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: hdrs, timeout }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode, body: d }));
    });
    r.on("timeout", () => { r.destroy(); resolve({ status: 0, body: "timeout" }); });
    r.on("error", (e) => resolve({ status: 0, body: e.code || e.message }));
    if (body) r.write(body);
    r.end();
  });
}

// 1) 本机 LLM 桥：ACP 运行时靠它出网。
// 判据是 TCP 能不能连上，不是某个 HTTP 路径的返回码 —— 桥把路径原样转发给上游，
// /v1/models 在上游本来就可能是 404，拿它当判据会在桥好好的时候报红。
// 桥没起也不算故障：编排器每次 run 前都会自己 ensureBridge，单跑 check 时它通常是关的。
function tcpProbe(port, host) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => { try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(2000);
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.once("timeout", () => done(false));
  });
}

const bridgePort = Number(new URL(LOCAL_LLM).port || 8899);
let bridgeUp = await tcpProbe(bridgePort, "127.0.0.1");
let bridgeNote = t("已在运行", "already running");
if (!bridgeUp) {
  const script = path.join(ROOT, "nodes", "win", "llm-bridge.mjs");
  const child = spawn(process.execPath, [script], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  for (let i = 0; i < 20 && !bridgeUp; i += 1) {
    await new Promise((s) => setTimeout(s, 500));
    bridgeUp = await tcpProbe(bridgePort, "127.0.0.1");
  }
  bridgeNote = bridgeUp ? t("未运行，已按编排器同款自启", "was down, auto-started the same way the orchestrator does") : t("起不来：", "failed to start: ") + script;
}
line(bridgeUp, t("本机 LLM 桥 ", "local LLM bridge ") + bridgePort, bridgeNote);

// 2) 执行节点：有台账、有 worker、绑在对的地址
const health = await req(GW_URL + "/health", { headers: { "X-DSH-Token": GW_TOKEN } });
let h = {};
try { h = JSON.parse(health.body); } catch {}
line(health.status === 200 && h.ok === true, t("执行节点 /health", "execution node /health"), health.status + " " + (h.node_id || health.body.slice(0, 60)));
line((h.workers || 0) > 0, t("执行节点 workers", "execution node workers"), String(h.workers));

// 3) 直连通道（可选，但控制面默认走它）
const wire = await req(WIRE + "/ping");
line(wire.status === 200, t("直连通道 /ping", "direct channel /ping"), wire.body.slice(0, 60));

// 4) 一次真实提交：跑一个 shell 任务并等结果，验证台账与轮询链路
const taskBody = JSON.stringify({
  task_id: "check-" + Date.now().toString(36),
  prompt: "echo CHECK_OK",
  runtime: "shell",
  timeout_s: 30,
});
const submit = await req(GW_URL + "/submit_task", {
  method: "POST",
  body: taskBody,
  headers: { "X-DSH-Token": GW_TOKEN, "Content-Type": "application/json" },
  timeout: 15000,
});
if (submit.status === 200 && JSON.parse(submit.body || "{}").task_id) {
  const id = JSON.parse(submit.body).task_id;
  line(true, t("提交任务", "submit task"), id);
  const deadline = Date.now() + 60000;
  let done = null;
  while (Date.now() < deadline) {
    const r = await req(GW_URL + "/get_result?task_id=" + encodeURIComponent(id), { headers: { "X-DSH-Token": GW_TOKEN } });
    try { done = JSON.parse(r.body); } catch {}
    if (done && ["completed", "failed", "cancelled"].includes(done.status)) break;
    await new Promise((s) => setTimeout(s, 400));
  }
  const out = ((done && (done.result_text || done.result)) || "").trim().slice(0, 40);
  line(!!done && done.status === "completed", t("任务执行", "task execution"), ((done && done.status) || "timeout") + (out ? "  " + out : ""));
} else {
  line(false, t("提交任务", "submit task"), submit.status + " " + submit.body.slice(0, 80));
}

// 5) 协议一致性：两个实现必须逐字节相同
for (const [name, script] of [[t("边界断言", "boundary assertions"), "protocol/check-boundaries.mjs"], [t("双实现 parity", "dual-implementation parity"), "protocol/test/parity.mjs"]]) {
  const r = spawnSync(process.execPath, [path.join(ROOT, script)], { encoding: "utf8", timeout: 120000 });
  const tail = (r.stdout || "").trim().split(/\r?\n/).pop() || (r.stderr || "").slice(0, 80);
  line(r.status === 0, name, tail);
}

console.log(failed ? t("\ncheck: " + failed + " 项未通过", "\ncheck: " + failed + " check(s) failed") : t("\ncheck: 全部通过", "\ncheck: all checks passed"));
process.exitCode = failed ? 1 : 0;
