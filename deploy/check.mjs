#!/usr/bin/env node
/**
 * 端到端健康检查（在 Windows 控制面执行）。
 *
 *   node deploy/check.mjs
 *   GW_URL=https://<node-host>:8800 GW_TOKEN=xxx node deploy/check.mjs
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
import { controlNode, tlsOf } from "../core/nodes.mjs";
import { fetchJson } from "../core/http.mjs";

// 语言：--lang/-L 或 AP_LANG（ap deploy check 会把 AP_LANG 传下来）。
const LANG_PICK = stripLangArgs(process.argv.slice(2));
setLang(pickLang({ explicit: LANG_PICK.lang, argv: LANG_PICK.argv }));
process.env.AP_LANG = getLang();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
/**
 * 地址、令牌、证书一律走 core/nodes.mjs：环境变量 > nodes.json > 本机默认。
 * 这个脚本以前把内网 IP、网关令牌、桥令牌写死在源码里，等于把某个人的
 * 网络拓扑当成了产品默认值 —— 换一台机器跑就全错，还会被误当成「检查通过」。
 */
let CONF;
try {
  CONF = controlNode();
} catch (e) {
  console.log(t("节点配置有误：", "node config is invalid: ") + e.message);
  process.exit(2);
}
const GW_URL = CONF.url;
const GW_TOKEN = CONF.token;
const LOCAL_LLM = process.env.LOCAL_LLM_URL || "http://127.0.0.1:8899";
/**
 * 直连通道的地址：清单里写了就用；否则按网关地址换端口推出来
 * （同一台机器，8800 是 API、8767 是直连口）。协议也跟着网关走，
 * 以免「API 已经上 https、直连还去捅 8767 的明文口」。
 */
const WIRE = CONF.wire || (() => {
  try {
    const u = new URL(GW_URL);
    u.port = "8767";
    return u.origin;
  } catch {
    return "http://127.0.0.1:8767";
  }
})();
// 直连口用自己的令牌；没配就跳过那一项，不要拿网关令牌去猜。
const BRIDGE_TOKEN = process.env.DSH_BRIDGE_TOKEN || "";

let failed = 0;
function line(ok, name, detail) {
  if (!ok) failed++;
  console.log((ok ? "PASS " : "FAIL ") + name.padEnd(28) + (detail ?? ""));
}

/**
 * 所有请求走 core/http.mjs 的 fetchJson：TLS 参数、Content-Length、超时
 * 只在那里实现一次。之前这里自带一份 http/https 分支，于是「API 上了 https、
 * 检查脚本还在明文」这种半瘫状态可以安静地存在很久。
 */
async function req(url, { headers = {}, timeout = 8000, method = "GET", body = null } = {}) {
  const r = await fetchJson(url, {
    method,
    body: body || undefined,
    headers,
    timeoutMs: timeout,
    tls: tlsOf(CONF),
    pin: CONF.pin || undefined,
  });
  const text = r.text || (r.error ? "error: " + r.error : "");
  return { status: r.status, body: text };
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
/**
 * 传输层。明文不算失败（单机与局域网里很常见），但必须打出来 ——
 * 「网线通道是明文」这件事以前只写在 README 的已知限制里，跑检查的人看不到。
 */
if (h.tls && h.tls.enabled) line(true, t("传输加密", "transport encryption"), "https · " + (h.tls.alt || ""));
else console.log("INFO " + t("传输加密", "transport encryption").padEnd(28) + t("明文 http（加密：node deploy/certs.mjs 然后给节点设 DSH_TLS_CERT/DSH_TLS_KEY）", "plain http (encrypt: node deploy/certs.mjs, then set DSH_TLS_CERT/DSH_TLS_KEY on the node)"));
if (!GW_TOKEN) line(false, t("节点令牌", "node token"), t("没有令牌：设 GW_TOKEN，或写进 nodes.json 的 token_env", "no token: set GW_TOKEN, or point nodes.json token_env at one"));

/**
 * 2.5) ssh 通道：部署的第二条路。它不是「必须通」——没装公钥时部署会退回执行口，
 * 那是设计好的降级，不是故障。这里只是把「这条备胎现在能用吗」摆出来，
 * 因为真到节点崩了才去发现它没配，就太晚了。
 */
if (CONF.ssh) {
  try {
    const ssh = await import("./ssh.mjs");
    const found = await ssh.findSsh(CONF.ssh.bin);
    const reach = await ssh.reachable(Object.assign({}, CONF.ssh, { bin: found.bin }));
    line(reach.ok, t("ssh 部署通道", "ssh deploy channel"), ssh.target(CONF.ssh) + " · " + found.version + (reach.ok ? " · " + reach.ms + "ms" : " · " + (reach.stderr || "exit " + reach.code)));
  } catch (e) {
    line(false, t("ssh 部署通道", "ssh deploy channel"), String(e.message || e).slice(0, 120));
  }
} else {
  console.log("INFO " + t("ssh 部署通道", "ssh deploy channel").padEnd(28) + t("未配置（部署只走执行口；节点崩了就送不上代码）", "unset (deploys use the port only; if the node dies there is no way in)"));
}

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
    if (done && ["completed", "failed", "cancelled", "orphaned"].includes(done.status)) break;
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
