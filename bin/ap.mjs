#!/usr/bin/env node
/**
 * ap —— 平台唯一入口：写计划 → 跑 → 看 → 收产物 → 部署，一个命令走完。
 *
 * 为什么要有它：以前一个动作一个脚本（编排器 / observe / cli / validate-plans /
 * deploy/*），路径和参数各记一套，人记不住，脚本也不好串。这里只做三件事：
 *
 *   1. 把动作名收成一张表（ap <动作>），统一 --help 与退出码；
 *   2. 把计划名解析成文件（ap run demo-pipeline 就能跑，不用背 orchestrator/plans/ 前缀）；
 *   3. 把命令委托给既有实现 —— 调度、统计、验收、落盘都不在这里重写。
 *      两个入口各算一遍「并行度」，比没有入口更糟。
 *
 * 用法：ap help / ap <动作> --help，完整说明见 docs/CLI.md。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PLANS_DIR, REPO, STATE_DIR } from '../core/paths.mjs';
import { loadPlan, describePlanErrors, routeTask, tally } from '../core/plan.mjs';
import { readLedgerFile } from '../core/ledger.mjs';
import { dw, pad } from '../core/text.mjs';
import { parse as parseProto, PROTOCOL_VERSION } from '../protocol/semantic.mjs';
import { parseArgs } from '../core/args.mjs';
import { loadRegistry, selectAgent, usesAgent } from '../core/agents.mjs';
import { t, getLang, pickLang, setLang, stripLangArgs } from '../core/i18n.mjs';

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// 在 Electron 宿主里跑时 process.execPath 指向 Electron 本体，拿它去 spawn .mjs 会再拉起一只
// Electron（并打一堆 os_crypt 报错）。真 node 用 AP_NODE 指定；从终端 `node bin/ap.mjs` 调起时
// execPath 本来就是 node。
const NODE = process.env.AP_NODE || (process.versions.electron ? '' : process.execPath);

const SIG = { ok: '✓', warn: '!', fail: '✗' };


// ── 委托 ───────────────────────────────────────────────
// 所有真实动作都在既有脚本里。这里只负责：换到仓库根目录、把信号转下去、
// 把子进程退出码原样带回来（脚本化时 `ap run ... || exit` 才有意义）。
function runScript(rel, argv) {
  return new Promise((resolve) => {
    const file = path.join(REPO, rel);
    if (!fs.existsSync(file)) {
      console.error(t('ap: 找不到 ' + rel + '（仓库不完整？）', 'ap: missing ' + rel + ' (incomplete checkout?)'));
      resolve(2);
      return;
    }
    if (!NODE) {
      console.error(t('ap: 当前进程是 Electron，需要设置 AP_NODE 指向真正的 node 可执行文件', 'ap: this process is Electron — set AP_NODE to a real node executable'));
      resolve(2);
      return;
    }
    const child = spawn(NODE, [file, ...argv], { cwd: REPO, stdio: 'inherit', env: process.env });
    const fwd = (sig) => {
      try {
        child.kill(sig);
      } catch {
        /* 已经退了 */
      }
    };
    process.once('SIGINT', fwd);
    process.once('SIGTERM', fwd);
    child.on('error', (err) => {
      console.error(t('ap: 启动失败 ' + err.message, 'ap: failed to start ' + err.message));
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      process.off('SIGINT', fwd);
      process.off('SIGTERM', fwd);
      resolve(code === null ? (signal ? 1 : 0) : code);
    });
  });
}

// ── 计划名 → 文件 ──────────────────────────────────────
function planNames() {
  try {
    return fs.readdirSync(PLANS_DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

function resolvePlan(arg) {
  if (!arg) return null;
  const tries = [];
  if (path.isAbsolute(arg)) {
    tries.push(arg);
  } else {
    tries.push(path.resolve(arg));
    // 不带路径也不带 .json 的裸名字，按 plans/ 下的计划名解析
    if (!/[\\/]/.test(arg)) {
      tries.push(path.join(PLANS_DIR, arg));
      tries.push(path.join(PLANS_DIR, arg + '.json'));
    }
  }
  for (const cand of tries) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

function needPlan(arg, usage) {
  const file = resolvePlan(arg);
  if (file) return file;
  console.error(t('ap: 找不到计划 ', 'ap: no such plan ') + (arg || t('(未给)', '(none)')));
  console.error(t('    用法: ', '    usage: ') + usage);
  const names = planNames();
  if (names.length) console.error(t('    计划: ', '    plans: ') + names.join(', '));
  process.exitCode = 2;
  process.exit(2);
}

// ── 计划一览 ───────────────────────────────────────────
// 装载（读 → 协议 strict → 图校验 → id）只在 core/plan.mjs 的 loadPlan 里做一次。
// 这四步的先后顺序是契约：schema 是 additionalProperties:false，内部 id 必须在它之后补；
// 环与悬空依赖 schema 管不到，漏掉 checkGraph 的计划会看起来可执行。
function planRow(name) {
  const file = path.join(PLANS_DIR, name + '.json');
  const loaded = loadPlan(file, { parse: parseProto });
  const row = { name, file, tasks: loaded.tasks.length, status: 'ok', error: '', counts: null, ledger: null };
  if (!loaded.ok) {
    row.status = 'invalid';
    row.error = describePlanErrors(loaded.errors);
    return row;
  }
  const led = readLedgerFile(STATE_DIR, loaded.id);
  if (led.exists && led.doc && led.doc.tasks) {
    row.ledger = led.file;
    row.counts = tally(loaded.tasks, led.doc);
  }
  return row;
}

function planRows() {
  return planNames().map(planRow);
}

function countsText(c, total) {
  if (!c) return t('未跑', 'not run');
  // orphaned 也是终态（不知道结果），算进「已收尾」，否则会永远显示 2/3。
  const done = (c.completed || 0) + (c.failed || 0) + (c.cancelled || 0) + (c.orphaned || 0);
  const bits = [done + '/' + total];
  if (c.running) bits.push(t('跑 ' + c.running, c.running + ' running'));
  if (c.verifying) bits.push(t('待验收 ' + c.verifying, c.verifying + ' verifying'));
  if (c.suspect) bits.push(t('失联 ' + c.suspect, c.suspect + ' suspect'));
  if (c.failed) bits.push(t('失败 ' + c.failed, c.failed + ' failed'));
  if (c.cancelled) bits.push(t('取消 ' + c.cancelled, c.cancelled + ' cancelled'));
  if (c.orphaned) bits.push(t('未知 ' + c.orphaned, c.orphaned + ' orphaned'));
  return bits.join(' · ');
}

function cmdPlans(argv) {
  const a = parseArgs(argv);
  const rows = planRows();
  if (a.has('json')) {
    console.log(JSON.stringify(rows, null, 2));
    return rows.some((r) => r.status !== 'ok') ? 1 : 0;
  }
  const bad = rows.filter((r) => r.status !== 'ok');
  console.log('');
  console.log('  ' + pad(t('计划', 'Plan'), 24) + pad(t('任务', 'Tasks'), 6) + t('台账', 'Ledger'));
  for (const r of rows) {
    if (r.status !== 'ok') {
      console.log('  ' + pad(r.name, 24) + pad('-', 6) + SIG.fail + ' ' + r.error.slice(0, 70));
      continue;
    }
    console.log('  ' + pad(r.name, 24) + pad(r.tasks, 6) + countsText(r.counts, r.tasks));
  }
  console.log('');
  console.log('  ' + rows.length + t(' 个计划', ' plans') + (bad.length
    ? t('，' + bad.length + ' 个不合法', ', ' + bad.length + ' invalid')
    : t('，全部通过协议校验', ', all pass protocol validation')));
  return bad.length ? 1 : 0;
}

// ── agents ─────────────────────────────────────────────
// 声明表本身别处没有入口：agents.json 是「谁来干」的唯一答案，看不见它，
// 就只能靠猜为什么这个任务跑成了只读。
// 规则里的正则源码是数据（它要匹配中文提示词），不能翻译。英文模式下把非 ASCII
// 转成 \uXXXX 显示：读数保持精确，又不至于在英文界面里冒出一个汉字。
function promptText(src) {
  if (getLang() !== 'en') return src;
  let out = '';
  for (const ch of String(src)) {
    const cp = ch.codePointAt(0);
    out += cp > 0x7e ? '\\u' + cp.toString(16).padStart(4, '0') : ch;
  }
  return out;
}

function registryJson(reg) {
  const agents = {};
  for (const [name, a] of Object.entries(reg.agents)) {
    agents[name] = {
      profile: a.profile,
      patch: a.patch_abs,
      patch_exists: a.patch_abs ? fs.existsSync(a.patch_abs) : null,
      capabilities: a.capabilities,
      description: a.description || undefined,
      description_en: a.description_en || undefined,
    };
  }
  return {
    file: reg.file,
    default_agent: reg.default_agent,
    agents,
    rules: reg.rules.map((r) => ({
      name: r.name, agent: r.agent, prompt: r.prompt_src, runtime: r.runtime, isolate: r.isolate,
    })),
  };
}

function cmdAgents(argv) {
  const a = parseArgs(argv);
  const reg = loadRegistry();
  const dump = registryJson(reg);

  // --plan 把「这份计划每个任务会落到谁身上」算出来：选择是确定性的，
  // 所以这个答案和真正跑的时候一致（包括规则命中与默认回落）。
  let perTask = null;
  const planArg = a.get('plan');
  if (planArg) {
    const file = needPlan(planArg, t('ap agents --plan <计划>', 'ap agents --plan <plan>'));
    const loaded = loadPlan(file, { parse: parseProto });
    if (!loaded.ok) {
      console.error(t('ap: 计划不合法：', 'ap: plan invalid: ') + describePlanErrors(loaded.errors));
      return 1;
    }
    perTask = [];
    for (const t of loaded.tasks) {
      // 走编排器同一个 routeTask：自己再抄一份「哪些关键词算 Mac」，
      // 就会在 ap agents 里给出和真正派发不一样的答案。
      const rt = routeTask(t).runtime;
      if (!usesAgent(rt)) {
        perTask.push({ id: t.task_id, runtime: rt, agent: null, reason: 'shell runtime (no agent)' });
        continue;
      }
      const probe = { ...t, _runtime: rt };
      try {
        const r = selectAgent(probe, reg);
        perTask.push({ id: t.task_id, runtime: rt, agent: r.name, profile: r.profile, reason: r.reason });
      } catch (err) {
        perTask.push({ id: t.task_id, runtime: rt, agent: null, error: String((err && err.message) || err) });
      }
    }
  }

  if (a.has('json')) {
    console.log(JSON.stringify(perTask ? { ...dump, plan: planArg, tasks: perTask } : dump, null, 2));
    return 0;
  }

  console.log('');
  console.log('  ' + t('声明表 ', 'registry ') + dump.file);
  console.log('  ' + t('默认   ', 'default  ') + dump.default_agent);
  console.log('');
  let bad = 0;
  for (const [name, ag] of Object.entries(dump.agents)) {
    const flag = name === dump.default_agent ? '*' : ' ';
    const patch = ag.patch ? (ag.patch_exists ? ag.patch : ag.patch + t('（缺失）', ' (missing)')) : '-';
    if (ag.patch && !ag.patch_exists) bad += 1;
    console.log('  ' + flag + ' ' + pad(name, 10) + pad('profile=' + ag.profile, 16) + 'capabilities=' + ag.capabilities.join(','));
    console.log('    ' + pad('patch', 10) + patch);
    const about = getLang() === 'en' ? (ag.description_en || ag.description) : ag.description;
    if (about) console.log('    ' + pad(t('说明', 'about'), 10) + about);
  }
  console.log('');
  if (!dump.rules.length) console.log('  ' + t('规则   （无，未声明 agent 的任务一律落到默认）', 'rules    (none — tasks without an agent fall back to the default)'));
  for (const r of dump.rules) {
    console.log('  ' + t('规则 ', 'rule ') + pad(r.name, 12) + '-> ' + pad(r.agent, 10) +
      (r.prompt ? 'prompt=/' + promptText(r.prompt) + '/i ' : '') +
      (r.runtime ? 'runtime=' + r.runtime.join('|') + ' ' : '') +
      (r.isolate === null ? '' : 'isolate=' + r.isolate));
  }

  if (perTask) {
    console.log('');
    console.log('  ' + t('计划 ' + planArg + ' 的分配：', 'assignment for plan ' + planArg + ':'));
    for (const t of perTask) {
      if (t.error) console.log('    ' + pad(t.id, 16) + 'ERR  ' + t.error);
      else if (!t.agent) console.log('    ' + pad(t.id, 16) + pad('-', 10) + pad('runtime=' + t.runtime, 18) + '(' + t.reason + ')');
      else console.log('    ' + pad(t.id, 16) + pad(t.agent, 10) + pad('runtime=' + t.runtime, 18) + '(' + t.reason + ')');
    }
  }
  console.log('');
  return bad ? 1 : 0;
}

// ── doctor ─────────────────────────────────────────────
/**
 * doctor 用的极简「装没装」探测：只在 PATH 与 PATHEXT 里找，不执行任何东西。
 * 真正的解析在 core/cli-agents.mjs（它还认 candidates 与 ~），这里只是为了
 * 不把一次体检变成「启动两个 CLI」。
 */
function resolveCliBin(def) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  const dirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const name of def.bin || []) {
    for (const dir of dirs) {
      for (const ext of exts) {
        try {
          if (fs.existsSync(path.join(dir, name + ext))) return path.join(dir, name + ext);
        } catch {
          /* 坏路径当没有 */
        }
      }
    }
  }
  return null;
}

function withTimeout(promise, ms, what) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(t(what + ' 超时 ' + ms + 'ms', what + ' timed out after ' + ms + 'ms'))), ms).unref()),
  ]);
}

function portFree(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host || '127.0.0.1');
  });
}

/**
 * ap nodes —— 节点清单的只读视图。
 * 为什么要单列一个命令：体检一次要跑二十来秒，而「我到底连的是哪台、
 * 令牌是文件里带的还是环境变量带的」通常是排障第一步，得能一问就答。
 */
async function cmdNodes(argv) {
  const args = parseArgs(argv, { flags: ['--json'] });
  const { controlNode, nodesPath } = await import('../core/nodes.mjs');
  let conf;
  try {
    conf = controlNode();
  } catch (err) {
    console.log('ap: ' + String((err && err.message) || err));
    return 1;
  }
  // parseArgs 把 --json 存成键 'json'（不含短横线），写成 has('--json') 永远为假 ——
  // 于是 ap nodes --json 会静默打印人读版。
  if (args.has('json')) {
    const safe = Object.assign({}, conf, { token: conf.token ? '***' : '', ca: conf.ca ? '<set>' : '' });
    console.log(JSON.stringify(safe, null, 2));
    return 0;
  }
  const row = (k, v) => console.log('  ' + pad(k, 12) + v);
  console.log(t('清单 ', 'registry ') + nodesPath() + (conf.exists ? '' : t('（不存在，用默认值）', ' (absent, using defaults)')));
  row(t('节点', 'node'), conf.name || t('（未指定）', '(unset)'));
  row(t('地址', 'url'), conf.url);
  if (conf.wire) row(t('直连', 'wire'), conf.wire);
  row(t('令牌', 'token'), conf.token ? t('已配置，来自 ', 'set, from ') + conf.tokenSource : t('没有', 'none'));
  row('CA', conf.ca || t('（未配置）', '(unset)'));
  row('pin', conf.pin || t('（未配置）', '(unset)'));
  row(t('监听', 'bind'), conf.bind + ':' + conf.port);
  row(t('放行', 'allow'), conf.allow.join(', '));
  row('ssh', conf.ssh
    ? (conf.ssh.user ? conf.ssh.user + '@' : '') + conf.ssh.host + ':' + conf.ssh.port + (conf.ssh.key ? t('  私钥 ', '  key ') + conf.ssh.key : t('  无指定私钥（用 ssh 默认）', '  no key (ssh default)'))
    : t('（未配置，部署只能走执行口）', '(unset — deploys must use the execution port)'));
  for (const w of conf.warnings) console.log('  ! ' + w);
  return 0;
}

async function cmdDoctor(argv) {
  const a = parseArgs(argv);
  const rows = [];
  const add = (name, level, detail) => rows.push({ name, level, detail });

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 24 ? 'ok' : 'fail', 'v' + process.versions.node + (process.versions.electron ? t('（Electron 宿主，委托请设 AP_NODE）', ' (Electron host — set AP_NODE to delegate)') : ''));

  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  } catch {
    /* 下面按缺失报 */
  }
  add(t('代码目录', 'code dir'), pkg ? 'ok' : 'fail', REPO + (pkg ? ' · v' + pkg.version : t(' · 找不到 package.json', ' · package.json not found')));

  let writable = false;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const probe = path.join(STATE_DIR, '.ap-doctor');
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe);
    writable = true;
  } catch {
    /* 不可写 */
  }
  // 全局 npm 安装时 REPO 在 node_modules 里：台账会跟着包一起被删/被覆盖。
  // 这不是错误（本地 .mjs 直接跑也合法），但必须让人看见，否则第一次写数据就踩坑。
  const inNodeModules = REPO.split(path.sep).includes('node_modules');
  add(
    t('数据目录', 'data dir'),
    !writable ? 'fail' : inNodeModules && !process.env.DSH_AGENT_HOME ? 'warn' : 'ok',
    STATE_DIR + (writable ? '' : t(' · 不可写', ' · not writable')) +
      (inNodeModules && !process.env.DSH_AGENT_HOME ? t(' · 在 node_modules 里，建议设 DSH_AGENT_HOME', ' · inside node_modules — set DSH_AGENT_HOME') : ''),
  );

  const plans = planRows();
  const bad = plans.filter((r) => r.status !== 'ok');
  add(t('计划', 'plans'), bad.length ? 'fail' : 'ok', plans.length + t(' 个', ' plan' + (plans.length === 1 ? '' : 's')) + (bad.length
    ? t(' · 不合法: ', ' · invalid: ') + bad.map((b) => b.name).join(', ')
    : t(' · 协议 ' + PROTOCOL_VERSION + ' 校验通过', ' · protocol ' + PROTOCOL_VERSION + ' validated')));

  const ran = plans.filter((r) => r.counts);
  const suspect = ran.reduce((n, r) => n + (r.counts.suspect || 0), 0);
  const inflight = ran.reduce((n, r) => n + (r.counts.running || 0), 0);
  add(t('台账', 'ledgers'), 'ok', ran.length + t(' 份 · ', ' files · ') + inflight + t(' 个在飞', ' in flight') + (suspect ? t(' · ' + suspect + ' 个失联（不知道 ≠ 失败）', ' · ' + suspect + ' suspect (unknown != failed)') : ''));

  // agent 声明表：不合法就是硬错（开跑前就会拒），patch 缺失会让子进程起不来，
  // profile 不在本机只是 warn —— 这台机器可能只跑 local 任务，远端节点另有一份。
  try {
    const reg = loadRegistry();
    const missingPatch = Object.values(reg.agents).filter((ag) => ag.patch_abs && !fs.existsSync(ag.patch_abs));
    let profileNote = '';
    try {
      const { profileExists } = await import('../core/acp.mjs');
      const missingProfile = Object.values(reg.agents).filter((ag) => !profileExists(ag.profile)).map((ag) => ag.profile);
      if (missingProfile.length) profileNote = t(' · 本机没有 profile: ', ' · profiles missing here: ') + [...new Set(missingProfile)].join(', ');
    } catch {
      /* acp 模块导入失败不该拖垮体检 */
    }
    add(
      t('助手', 'agents'),
      missingPatch.length ? 'fail' : profileNote ? 'warn' : 'ok',
      Object.keys(reg.agents).length + t(' 个 · 默认 ', ' · default ') + reg.default_agent + ' · ' + reg.rules.length + t(' 条规则', ' rule' + (reg.rules.length === 1 ? '' : 's')) +
        (missingPatch.length ? t(' · patch 缺失: ', ' · patch missing: ') + missingPatch.map((x) => x.patch).join(', ') : '') + profileNote,
    );
  } catch (err) {
    add(t('助手', 'agents'), 'fail', String((err && err.message) || err));
  }

  /**
   * 外部 CLI 适配器：声明了却不在这台机器上，等于计划里写了个跑不起来的 runtime。
   * 这里只报告「找到没 / 缺哪个环境变量」，不代跑 —— 一次 codex 调用是几十秒和真钱。
   */
  try {
    const { loadCliAgents } = await import('../core/cli-agents.mjs');
    const creg = loadCliAgents();
    const names = Object.keys(creg.agents);
    if (creg.missing || !names.length) {
      add(t('适配器', 'adapters'), 'ok', t('未声明（只用内置运行时）', 'none declared (built-in runtimes only)'));
    } else {
      const bad = [];
      const warn = [];
      for (const name of names) {
        const def = creg.agents[name];
        const lack = (def.env_required || []).filter((k) => !process.env[k]);
        const found = resolveCliBin(def);
        if (!found) bad.push(t(name + ' 未安装', name + ' not installed'));
        else if (lack.length) warn.push(name + t(' 缺 ', ' missing ') + lack.join(','));
      }
      // 声明了却没装 = 这台机器跑不了这个 runtime，但内置运行时照常能用 ——
      // 所以这里只 warn。真要跑时节点会直接失败并报 cli_agent_not_installed，
      // 不会静默退回别的运行时。
      add(
        t('适配器', 'adapters'),
        bad.length || warn.length ? 'warn' : 'ok',
        names.length + t(' 个 · ', ' · ') + names.join(', ') + (bad.length ? ' · ' + bad.join(', ') : '') + (warn.length ? ' · ' + warn.join(' · ') : ''),
      );
    }
  } catch (err) {
    add(t('适配器', 'adapters'), 'fail', String((err && err.message) || err));
  }

  /**
   * 节点：地址、令牌来源、传输是否加密，三件事一起打。
   * 以前只打 GW_URL，于是「令牌其实是文件里带的」「链路是明文」这两件事
   * 都要等到跑挂了才发现。
   */
  let nodeConf = null;
  try {
    const { controlNode } = await import('../core/nodes.mjs');
    nodeConf = controlNode();
  } catch (err) {
    add(t('节点配置', 'node config'), 'fail', String((err && err.message) || err));
  }
  const gwUrl = nodeConf ? nodeConf.url : process.env.GW_URL || 'http://127.0.0.1:8800';
  if (nodeConf) {
    const where = nodeConf.name ? 'nodes.json:' + nodeConf.name : nodeConf.exists ? 'nodes.json' : t('默认值', 'defaults');
    add(
      t('节点地址', 'node url'),
      nodeConf.exists || nodeConf.url ? 'ok' : 'warn',
      gwUrl + ' · ' + where + t(' · 令牌来自 ', ' · token from ') + nodeConf.tokenSource,
    );
    for (const w of nodeConf.warnings) add(t('节点配置', 'node config'), 'warn', w);
  }
  try {
    const { clientFromEnv } = await import('../core/gateway-client.mjs');
    const h = await withTimeout(clientFromEnv().health(), 3000, t('节点健康检查', 'node health check'));
    const tlsText = h.tls && h.tls.enabled ? t('https（', 'https (') + h.tls.alt + ')' : t('明文 http', 'plain http');
    add(
      t('节点', 'node'),
      h.tls && h.tls.enabled ? 'ok' : 'warn',
      gwUrl + ' · ' + (h.version ? 'v' + h.version + ' · ' : '') + (h.workers === undefined ? '?' : h.workers) + ' worker · ' + tlsText,
    );
  } catch (err) {
    add(t('节点', 'node'), 'warn', gwUrl + t(' · 不可达（本地计划照常能跑，远程任务会等）', ' · unreachable (local plans still run; remote tasks will wait)'));
  }

  const port = Number(process.env.CONSOLE_PORT || 8790);
  const free = await portFree(port);
  let portDetail = port + (free ? t(' 空闲', ' free') : t(' 已被占用', ' in use'));
  if (!free) {
    const { describePort } = await import('../core/ports.mjs');
    const owner = await describePort(port);
    portDetail += owner ? ' (' + owner + ')' : t('，换端口：ap console --port 8791', ' — try ap console --port 8791');
  }
  add(t('控制台端口', 'console port'), free ? 'ok' : 'warn', portDetail);

  if (a.has('json')) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log('');
    const nameW = Math.max(12, ...rows.map((r) => dw(r.name) + 2));
    for (const r of rows) console.log('  ' + SIG[r.level] + ' ' + pad(r.name, nameW) + r.detail);
    console.log('');
  }
  const fails = rows.filter((r) => r.level === 'fail').length;
  if (!a.has('json')) console.log(fails ? t('doctor: ' + fails + ' 项失败', 'doctor: ' + fails + ' check(s) failed') : t('doctor: 全部通过', 'doctor: all checks passed'));
  return fails ? 1 : 0;
}

// ── test ───────────────────────────────────────────────
// 复用 package.json 的 test:all（与 CI 同一条链），只是按词过滤、失败即停。
async function cmdTest(argv) {
  const a = parseArgs(argv);
  const filter = a.positional[0] || '';
  let all = '';
  try {
    all = String(JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts['test:all'] || '');
  } catch {
    console.error(t('ap: 读不到 package.json 的 test:all', 'ap: cannot read test:all from package.json'));
    return 2;
  }
  const steps = all
    .split('&&')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^node\s+/, ''));
  const picked = filter ? steps.filter((s) => s.includes(filter)) : steps;
  if (!picked.length) {
    console.error(t('ap: 没有匹配 "' + filter + '" 的测试', 'ap: no test matches "' + filter + '"'));
    console.error(t('    可用的: ', '    available: ') + steps.map((s) => path.basename(s)).join(', '));
    return 2;
  }
  let code = 0;
  for (const step of picked) {
    const argv2 = step.split(/\s+/);
    console.log('▶ ' + step);
    const c = await runScript(argv2[0], argv2.slice(1));
    if (c !== 0) {
      console.error('✗ ' + step); 
      code = c || 1;
      break;
    }
  }
  return code;
}

// ── version ────────────────────────────────────────────
function cmdVersion(argv) {
  const a = parseArgs(argv);
  if (a.has('json')) {
    console.log(JSON.stringify({ ap: VERSION, protocol: PROTOCOL_VERSION, node: process.versions.node, repo: REPO, lang: getLang() }, null, 2));
    return 0;
  }
  console.log('ap ' + VERSION + ' · protocol ' + PROTOCOL_VERSION + ' · node v' + process.versions.node);
  console.log('repo ' + REPO);
  return 0;
}

// ── 校验单个计划（与 validate-plans.mjs 同一个 loadPlan，只是针对指定文件）──
function checkPlanFile(file) {
  const r = loadPlan(file, { parse: parseProto });
  if (!r.ok) return { ok: false, detail: describePlanErrors(r.errors).slice(0, 110) };
  return {
    ok: true,
    detail: 'id=' + r.id + ' tasks=' + r.tasks.length +
      (r.warnings.length ? t(' · ' + r.warnings.length + ' 条警告', ' · ' + r.warnings.length + ' warning(s)') : ''),
  };
}

// ── 帮助 ───────────────────────────────────────────────
const GROUPS = [
  [() => t('计划', 'Plans'), [
    [() => t('run <计划> [--state <dir>] [--reset]', 'run <plan> [--state <dir>] [--reset]'), () => t('从头跑一个计划（旧台账自动存档；--reset 连未结束任务一起放弃）', 'run a plan from the top (old ledger is archived; --reset also drops unfinished tasks)')],
    [() => t('resume <计划> [--state <dir>]', 'resume <plan> [--state <dir>]'), () => t('接着上次的台账续跑，不重跑已完成的', 'resume from the last ledger; completed tasks are not re-run')],
    [() => t('status <计划>', 'status <plan>'), () => t('看台账里每个任务的状态', 'per-task status from the ledger')],
    [() => t('plans [--json]', 'plans [--json]'), () => t('列出计划：任务数、台账进度、校验结果', 'list plans: task count, ledger progress, validation result')],
    [() => t('validate [计划…] [--verbose]', 'validate [plan…] [--verbose]'), () => t('校验计划；不带参数校验全部 + 负样本', 'validate plans; with no argument validates all plus the negative samples')],
    [() => t('agents [--plan <计划>] [--json]', 'agents [--plan <plan>] [--json]'), () => t('看助手声明表（agents.json）；--plan 算出每个任务落到谁', 'show the agent registry (agents.json); --plan resolves who gets each task')],
  ]],
  [() => t('观察', 'Inspect'), [
    [() => t('progress <计划> [--watch] [--json]', 'progress <plan> [--watch] [--json]'), () => t('进度；--watch 持续刷新', 'progress; --watch keeps refreshing')],
    [() => t('watch <计划>', 'watch <plan>'), () => t('progress --watch 的简写', 'shorthand for progress --watch')],
    [() => t('debug <计划>', 'debug <plan>'), () => t('墙钟 · 并行度 · 关键路径 · 级联失败', 'wall clock / parallelism / critical path / cascading failure')],
    [() => t('pull <计划>', 'pull <plan>'), () => t('把节点上的产物拉回本地', 'pull artifacts from the node back to this machine')],
    [() => t('artifacts <计划>', 'artifacts <plan>'), () => t('列出已落盘的产物', 'list artifacts already on disk')],
  ]],
  [() => t('服务与运维', 'Serve & operate'), [
    [() => t('start [--port] [--no-open] [计划名]', 'start [--port] [--no-open] [plan]'), () => t('一键启动：选端口、等就绪、开浏览器（被占用自动换）', 'one-click start: pick a port, wait until it answers, open a browser')],
    [() => t('console [--host] [--port] [--no-run]', 'console [--host] [--port] [--no-run]'), () => t('起 Web 控制台（默认 127.0.0.1:8790）', 'start the web console (default 127.0.0.1:8790)')],
    [() => t('node <子命令> …', 'node <subcommand> …'), () => t('节点客户端：health/submit/wait/list/logs/cancel/…', 'node client: health/submit/wait/list/logs/cancel/…')],
    [() => t('doctor [--json]', 'doctor [--json]'), () => t('体检：node、数据目录、计划、台账、助手、节点、端口', 'health check: node, data dir, plans, ledgers, agents, node, port')],
    [() => t('deploy check', 'deploy check'), () => t('端到端健康检查（本机桥 → 节点 → 直连通道 → 协议）', 'end-to-end check (local bridge -> node -> direct channel -> protocol)')],
    [() => t('deploy push [--check] [--no-swap] [--ssh|--http]', 'deploy push [--check] [--no-swap] [--ssh|--http]'), () => t('打包上传并热切换 Mac 节点（默认优先 ssh，连不上退回执行口）', 'pack, upload and hot-swap the Mac node (ssh first, falls back to the port)')],
    [() => t('selfcheck [计划名]', 'selfcheck [plan]'), () => t('跑全部计划并核对 EXPECT 表', 'run every plan and check it against the EXPECT table')],
    [() => t('test [过滤词]', 'test [filter]'), () => t('跑 test:all（与 CI 同一条链），失败即停', 'run test:all (the same chain as CI), stopping at the first failure')],
  ]],
  [() => t('其它', 'Other'), [
    [() => t('version [--json]', 'version [--json]'), () => t('版本、协议版本、node、仓库路径', 'version, protocol version, node, repository path')],
    [() => t('help [动作]', 'help [action]'), () => t('这份帮助', 'this help')],
  ]],
];

const NODE_SUB = ['health', 'submit', 'wait', 'list', 'logs', 'cancel', 'artifacts', 'artifact', 'accept', 'worktree'];

function printHelp(topic) {
  const rows = GROUPS.flatMap(([, list]) => list);
  if (topic) {
    for (const [usage, desc] of rows) {
      if (usage().split(/\s+/)[0] === topic) {
        console.log('');
        console.log('  ap ' + usage());
        console.log('  ' + desc());
        console.log('');
        return 0;
      }
    }
    console.error(t('ap: 没有这个动作 ', 'ap: no such action ') + topic);
    return 2;
  }
  console.log('');
  console.log('  ap ' + VERSION + ' ' + t('—— 平台唯一入口（写计划 → 跑 → 看 → 收产物 → 部署）', '— the only entry point (write plan -> run -> inspect -> fetch artifacts -> deploy)'));
  console.log('');
  console.log('  ' + t('用法: ap <动作> [参数]', 'usage: ap <action> [args]'));
  const w = Math.max(...rows.map(([u]) => dw('ap ' + u()))) + 2;
  for (const [group, list] of GROUPS) {
    console.log('');
    console.log('  ' + group());
    for (const [usage, desc] of list) {
      const left = 'ap ' + usage();
      console.log('    ' + left + ' '.repeat(Math.max(2, w - dw(left))) + desc());
    }
  }
  console.log('');
  console.log('  ' + t('例子', 'examples'));
  console.log(t(
    '    ap plans                        # 有哪些计划、跑过没有、跑到哪',
    '    ap plans                        # what plans exist, whether they ran, how far they got'));
  console.log(t(
    '    ap run verifying-e2e            # 计划名直接给，不用写 orchestrator/plans/ 前缀',
    '    ap run verifying-e2e            # bare plan name, no orchestrator/plans/ prefix'));
  console.log(t(
    '    ap watch parallel-mixed         # 一直盯着这次运行',
    '    ap watch parallel-mixed         # keep watching this run'));
  console.log(t(
    '    ap debug parallel-mixed         # 为什么慢、慢在哪条链',
    '    ap debug parallel-mixed         # why it is slow, and where'));
  console.log(t(
    '    ap start                        # 一键起控制台并打开浏览器（端口被占自动换）',
    '    ap start                        # one-click console start, opens a browser'));
  console.log(t(
    '    ap console --port 8791          # 换个端口起控制台',
    '    ap console --port 8791          # start the console on another port'));
  console.log('');
  console.log('  ' + t('环境变量', 'environment'));
  console.log(t(
    '    AP_NODE          真 node 路径（在 Electron 里跑时必须设）',
    '    AP_NODE          path to a real node (required when running inside Electron)'));
  console.log(t(
    '    AP_LANG          输出语言 zh|en（也可以 --lang）',
    '    AP_LANG          output language, zh|en (or pass --lang)'));
  console.log(t(
    '    GW_URL/GW_TOKEN  覆盖节点地址与令牌（默认读 nodes.json，见 ap nodes）',
    '    GW_URL/GW_TOKEN  execution node address and token (ap node*, ap doctor)'));
  console.log(t(
    '    CONSOLE_*        控制台监听与鉴权',
    '    CONSOLE_*        console listen address and auth'));
  console.log('');
  console.log(t(
    '  完整说明见 docs/CLI.md（英文 docs/CLI.en.md）；退出码：0 成功 / 1 失败 / 2 用法错误',
    '  Full reference: docs/CLI.en.md (Chinese: docs/CLI.md); exit codes: 0 ok / 1 failed / 2 usage error'));
  console.log('');
  return 0;
}

// ── run：先看清台账，再决定是「从头跑」还是「接着跑」──────────────
// 不加这一步的话，对一个已经跑完的计划再 ap run，编排器会把台账当成「全完成」
// 直接退出并打印 SUCCEEDED —— 看起来 0.4s 成功，其实一个任务都没派。
const IN_FLIGHT = new Set(['pending', 'submitted', 'running', 'suspect']);

function cmdRun(argv) {
  const reset = argv.includes('--reset');
  const rest = argv.filter((x) => x !== '--reset');
  const file = needPlan(rest[0], t('ap run <计划>', 'ap run <plan>'));
  const rest2 = rest.slice(1);

  // id 与「计划本身是否合法」无关：读不出来也要能算出名字，否则台账守卫失效。
  // 真正的报错交给编排器，这里不抢答。
  let id = loadPlan(file).id;
  let dir = STATE_DIR;
  const si = rest2.indexOf('--state');
  if (si >= 0 && rest2[si + 1]) dir = path.resolve(rest2[si + 1]);

  const led = readLedgerFile(dir, id);
  if (led.exists) {
    const tasks = led.doc.tasks || {};
    const names = Object.keys(tasks);
    const flying = names.filter((n) => IN_FLIGHT.has(tasks[n].status));
    const done = names.filter((n) => tasks[n].status === 'completed').length;

    if (flying.length && !reset) {
      console.error(t(
        'ap: 台账里还有 ' + flying.length + ' 个没结束的任务（' + flying.slice(0, 4).join(', ') + (flying.length > 4 ? ' …' : '') + '），从头跑会丢掉对它们的跟踪',
        'ap: the ledger still has ' + flying.length + ' unfinished task(s) (' + flying.slice(0, 4).join(', ') + (flying.length > 4 ? ' …' : '') + '); running from the top would stop tracking them'));
      console.error(t(
        'ap: 接着跑用 ap resume ' + id + '；确实要重跑用 ap run ' + id + ' --reset',
        'ap: continue with ap resume ' + id + '; to really start over use ap run ' + id + ' --reset'));
      return 2;
    }
    // 存档而不是删：上一轮的台账是排障证据，重跑不该把它抹了。
    const prev = path.join(dir, id + '.prev.json');
    try {
      fs.copyFileSync(led.file, prev);
      fs.unlinkSync(led.file);
      console.log(t(
        'ap: 台账已存档为 ' + path.basename(prev) + '，本次从头跑' + (flying.length ? '（--reset：放弃跟踪 ' + flying.length + ' 个未结束任务）' : '（上轮 completed ' + done + '/' + names.length + '；想续跑用 ap resume）'),
        'ap: ledger archived as ' + path.basename(prev) + ', running from the top' + (flying.length ? ' (--reset: dropping track of ' + flying.length + ' unfinished task(s))' : ' (previous round completed ' + done + '/' + names.length + '; use ap resume to continue)')));
    } catch (err) {
      console.error(t('ap: 台账归档失败：', 'ap: failed to archive the ledger: ') + String((err && err.message) || err));
      return 1;
    }
  }

  return runScript('orchestrator/orchestrator.mjs', ['run', file, ...rest2]);
}

// ── 动作表 ─────────────────────────────────────────────
// 全部委托：调度在 orchestrator.mjs，统计在 observe.mjs，节点接口在 cli.mjs。
// 这里只解析计划名，不重新实现任何一件事。
const ACTIONS = {
  run: (r) => cmdRun(r),
  resume: (r) => runScript('orchestrator/orchestrator.mjs', ['resume', needPlan(r[0], t('ap resume <计划>', 'ap resume <plan>')), ...r.slice(1)]),
  status: (r) => runScript('orchestrator/orchestrator.mjs', ['status', needPlan(r[0], t('ap status <计划>', 'ap status <plan>')), ...r.slice(1)]),
  plans: (r) => cmdPlans(r),
  agents: (r) => cmdAgents(r),
  nodes: (r) => cmdNodes(r),
  validate: async (r) => {
    const names = r.filter((x) => !x.startsWith('-'));
    if (!names.length) return runScript('orchestrator/validate-plans.mjs', r);
    let code = 0;
    console.log('');
    for (const n of names) {
      const file = needPlan(n, t('ap validate [计划…]', 'ap validate [plan…]'));
      const res = checkPlanFile(file);
      console.log('  ' + (res.ok ? 'ok    ' : 'FAIL  ') + pad(path.basename(file), 28) + res.detail);
      if (!res.ok) code = 1;
    }
    console.log('');
    return code;
  },
  progress: (r) => runScript('orchestrator/observe.mjs', ['progress', needPlan(r[0], t('ap progress <计划>', 'ap progress <plan>')), ...r.slice(1)]),
  watch: (r) => {
    const rest = r.slice(1);
    if (!rest.includes('--watch')) rest.push('--watch');
    return runScript('orchestrator/observe.mjs', ['progress', needPlan(r[0], t('ap watch <计划>', 'ap watch <plan>')), ...rest]);
  },
  debug: (r) => runScript('orchestrator/observe.mjs', ['debug', needPlan(r[0], t('ap debug <计划>', 'ap debug <plan>')), ...r.slice(1)]),
  pull: (r) => runScript('orchestrator/observe.mjs', ['pull', needPlan(r[0], t('ap pull <计划>', 'ap pull <plan>')), ...r.slice(1)]),
  artifacts: (r) => runScript('orchestrator/observe.mjs', ['artifacts', needPlan(r[0], t('ap artifacts <计划>', 'ap artifacts <plan>')), ...r.slice(1)]),
  start: (r) => runScript('bin/start.mjs', r),
  console: (r) => runScript('orchestrator/console/server.mjs', r),
  node: (r) => {
    if (!r.length || r[0].startsWith('-')) {
      console.log('');
      console.log('  ' + t('用法: ap node <子命令> …   （等价于 node orchestrator/cli.mjs …）', 'usage: ap node <subcommand> …   (same as node orchestrator/cli.mjs …)'));
      console.log('  ' + t('子命令: ', 'subcommands: ') + NODE_SUB.join(' '));
      console.log(t('  例: ap node health / ap node submit "<prompt>" / ap node list 20', '  e.g. ap node health / ap node submit "<prompt>" / ap node list 20'));
      console.log('');
      return 0;
    }
    return runScript('orchestrator/cli.mjs', r);
  },
  doctor: (r) => cmdDoctor(r),
  deploy: (r) => {
    const sub = r[0];
    if (sub === 'check') return runScript('deploy/check.mjs', r.slice(1));
    if (sub === 'push') return runScript('deploy/push-mac.mjs', r.slice(1));
    console.error(t('ap: 用法 ap deploy check | ap deploy push [--check] [--no-swap] [--ssh|--http]', 'ap: usage: ap deploy check | ap deploy push [--check] [--no-swap] [--ssh|--http]'));
    return 2;
  },
  selfcheck: (r) => runScript('orchestrator/selfcheck.mjs', r),
  test: (r) => cmdTest(r),
  version: (r) => cmdVersion(r),
  help: (r) => printHelp(r[0]),
};

// ── 入口 ───────────────────────────────────────────────
// 语言先定：--lang/-L 在这里摘掉，剩下的参数原样传给下面的动作，
// 同时写回 AP_LANG —— 委托出去的子进程（orchestrator / observe / console / node）
// 各自 import core/i18n.mjs 时就能看到同一个选择，不用每个脚本都再解析一遍 --lang。
const LANG_PICK = stripLangArgs(process.argv.slice(2));
setLang(pickLang({ explicit: LANG_PICK.lang, argv: LANG_PICK.argv }));
process.env.AP_LANG = getLang();
const ARGV = LANG_PICK.argv;
// 裸 ap / ap --help / ap -h 都当帮助。其余情况原样保留参数顺序——
// 重新排过一次顺序，会把跟在开关后面的取值挪到前面，委托过去的脚本就解析错了。
const hasCmd = !!ARGV[0] && !ARGV[0].startsWith('-');
const cmd = hasCmd ? ARGV[0] : 'help';
const rest = hasCmd ? ARGV.slice(1) : ARGV.filter((x) => !x.startsWith('-'));

const fn = ACTIONS[cmd];
if (!fn) {
  console.error(t('ap: 未知动作 ', 'ap: unknown action ') + cmd);
  console.error(t('    可用: ', '    available: ') + Object.keys(ACTIONS).join(', '));
  console.error(t('    ap help 看完整说明', '    ap help for the full list'));
  process.exitCode = 2;
} else {
  Promise.resolve(fn(rest)).then((code) => {
    if (typeof code === 'number') process.exitCode = code;
  });
}
