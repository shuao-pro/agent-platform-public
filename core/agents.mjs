/**
 * agent 选择：这个任务该由哪个"助手"（dsh profile）来跑。
 *
 * 与 core/plan.mjs 的 routeTask 同一层、同一种实现方式：声明表 + 普通代码。
 * 不调 LLM 的理由也一样——判定必须可重放（resume 要从台账重建调度状态）、
 * 同一份计划两次派发必须落在同一个助手上（否则失败无法归因）、
 * 而且"四十个任务每轮判四十次就绪"意味着几十秒延迟和真实费用。
 *
 * 真正的能力边界不在这张表里，而在 profile 层：registry 里的 profile / patch
 * 决定子进程怎么起，权限 preset 与工具白名单决定它物理上能做什么。这里的
 * capabilities 只用于"提前拒掉注定做不到的组合"，避免把只读 agent 派去写文件、
 * 跑满三次重试才失败。
 *
 * 判定优先级（确定性，第一条命中即返回）：
 *   1. task.agent —— 计划显式声明，永远优先
 *   2. rules[]    —— prompt / runtime / isolate 条件表，按文件顺序第一条命中
 *   3. default_agent
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './paths.mjs';

/** 声明表的位置。测试与多环境可以覆盖，但默认就是仓库根的那一份。 */
export function registryPath() {
  return process.env.AP_AGENTS_FILE ? path.resolve(process.env.AP_AGENTS_FILE) : path.join(REPO, 'agents.json');
}

const cache = new Map(); // file -> { key, registry }

/**
 * 读并编译声明表。按 mtime:size 缓存：编辑 agents.json 不用重启控制面。
 * 编译期的错（规则指向不存在的 agent、正则写坏）在这里就抛，不要留到派发时。
 */
export function loadRegistry(file = registryPath()) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error('agents registry not found: ' + file);
  }
  const key = String(st.mtimeMs) + ':' + String(st.size);
  const hit = cache.get(file);
  if (hit && hit.key === key) return hit.registry;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error('agents registry is not valid JSON (' + file + '): ' + String((err && err.message) || err));
  }
  const registry = compileRegistry(raw, file);
  cache.set(file, { key, registry });
  return registry;
}

/**
 * 校验 + 归一化：能力补齐、patch 解析成绝对路径、规则预编译成正则。
 * 返回的对象是纯数据（可以 JSON.stringify 出来给 ap agents 用）。
 */
export function compileRegistry(raw, file = 'agents.json') {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('agents registry must be a JSON object (' + file + ')');
  }
  const src = raw.agents;
  if (!src || typeof src !== 'object' || Array.isArray(src) || Object.keys(src).length === 0) {
    throw new Error('agents registry needs a non-empty "agents" object (' + file + ')');
  }
  const agents = {};
  for (const [name, def] of Object.entries(src)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(name)) {
      errors.push('agent name "' + name + '" must match ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$');
      continue;
    }
    if (!def || typeof def !== 'object') {
      errors.push('agent "' + name + '" must be an object');
      continue;
    }
    const profile = typeof def.profile === 'string' ? def.profile.trim() : '';
    if (!profile) errors.push('agent "' + name + '" needs a "profile" (the dsh profile to boot)');
    const capabilities = Array.isArray(def.capabilities) ? def.capabilities.map(String) : [];
    if (!capabilities.length) errors.push('agent "' + name + '" needs a non-empty "capabilities" array');
    let patch = null;
    let patchAbs = null;
    if (def.patch !== undefined && def.patch !== null && def.patch !== '') {
      if (typeof def.patch !== 'string') errors.push('agent "' + name + '" patch must be a string path');
      else {
        patch = def.patch;
        // 相对路径按仓库根解析：registry 跟着代码走，不跟着人的 cwd 走。
        patchAbs = path.isAbsolute(patch) ? patch : path.join(REPO, patch);
      }
    }
    agents[name] = {
      name,
      profile,
      patch,
      patch_abs: patchAbs,
      capabilities,
      description: typeof def.description === 'string' ? def.description : '',
      // 可选英文说明：ap agents --lang en / 控制台英文界面用它。没有就回退中文，
      // 不强迫已有的声明表补翻译（少一个字段不该让体检失败）。
      description_en: typeof def.description_en === 'string' ? def.description_en : '',
    };
  }

  const rules = [];
  for (const [i, r] of (Array.isArray(raw.rules) ? raw.rules : []).entries()) {
    if (!r || typeof r !== 'object') {
      errors.push('rules[' + i + '] must be an object');
      continue;
    }
    if (!agents[r.agent]) {
      errors.push('rules[' + i + '] points at unknown agent "' + String(r.agent) + '"');
      continue;
    }
    let re = null;
    if (r.prompt !== undefined) {
      if (typeof r.prompt !== 'string') errors.push('rules[' + i + '].prompt must be a string (regex source)');
      else {
        try {
          re = new RegExp(r.prompt, 'i');
        } catch (err) {
          errors.push('rules[' + i + '].prompt is not a valid regex: ' + String((err && err.message) || err));
        }
      }
    }
    const runtimes = r.runtime === undefined ? null : Array.isArray(r.runtime) ? r.runtime.map(String) : [String(r.runtime)];
    rules.push({
      name: typeof r.name === 'string' && r.name ? r.name : 'rules[' + i + ']',
      agent: r.agent,
      prompt: re,
      prompt_src: typeof r.prompt === 'string' ? r.prompt : null,
      runtime: runtimes,
      isolate: typeof r.isolate === 'boolean' ? r.isolate : null,
    });
  }

  const defaultAgent = raw.default_agent === undefined ? Object.keys(agents)[0] : String(raw.default_agent);
  if (!agents[defaultAgent]) errors.push('default_agent "' + defaultAgent + '" is not a declared agent');

  if (errors.length) throw new Error('agents registry invalid (' + file + '): ' + errors.join('; '));
  return { file, version: raw.version || 1, default_agent: defaultAgent, agents, rules };
}

/**
 * 这个运行时有没有「助手」可言。
 * shell 任务是 cmd.exe / zsh 直接跑命令，不起 ACP 会话；给它记一个 coder
 * 只会让台账说谎（看起来像跑过 dsh，实际没有）。规则放在这里一份，
 * 编排器与 ap agents 才不会一个说 coder、一个说「没有」。
 */
export const AGENT_RUNTIMES = Object.freeze(['local_dsh', 'dsh_next']);

export function usesAgent(runtime) {
  return AGENT_RUNTIMES.includes(String(runtime || ''));
}

/**
 * 把声明表里的 patch 路径解析成某一台机器上的绝对路径。
 * 控制面与节点共用这一份：各自 path.join 一次，迟早有一边忘了「相对仓库根」这个约定。
 */
export function resolvePatch(patch, root) {
  if (!patch) return null;
  return path.isAbsolute(patch) ? patch : path.join(root, patch);
}

/**
 * 任务需要什么能力。
 *   read  —— 所有任务都要（读文件、看结果）
 *   write —— 声明了 isolate 或 require_artifacts：要建 worktree/落产物，必然要写盘
 * 只从协议字段推导，不猜 prompt。猜 prompt 会得出"同一份计划两次判不同"的结论。
 */
export function taskNeeds(task) {
  const needs = ['read'];
  if (task.isolate || task.require_artifacts) needs.push('write');
  return needs;
}

/**
 * 选一个 agent。返回 { name, profile, patch_abs, capabilities, reason }，抛错即不可用。
 * task 需要带 runtime（routeTask 的结果）才能让 runtime 规则生效。
 */
export function selectAgent(task, registry) {
  const agents = registry.agents;
  const id = task.id || task.task_id || '?';
  let picked = null;
  let reason = '';

  if (task.agent) {
    const name = String(task.agent);
    if (!agents[name]) {
      throw new Error('task ' + id + ': unknown agent "' + name + '" (agents: ' + Object.keys(agents).join(', ') + ')');
    }
    picked = agents[name];
    reason = 'explicit agent in plan';
  }

  if (!picked) {
    const rt = task._runtime || task.runtime;
    for (const rule of registry.rules) {
      if (rule.prompt && !rule.prompt.test(String(task.prompt || ''))) continue;
      if (rule.runtime && rt && !rule.runtime.includes(rt)) continue;
      if (rule.isolate !== null && Boolean(task.isolate) !== rule.isolate) continue;
      picked = agents[rule.agent];
      reason = 'rule ' + rule.name;
      break;
    }
  }

  if (!picked) {
    picked = agents[registry.default_agent];
    reason = 'default_agent';
  }

  const needs = taskNeeds(task);
  const lacks = needs.filter((n) => !picked.capabilities.includes(n));
  if (lacks.length) {
    throw new Error(
      'task ' + id + ': agent "' + picked.name + '" cannot do it (needs ' + needs.join(',') +
        ', has ' + picked.capabilities.join(',') + ')',
    );
  }
  return {
    name: picked.name,
    profile: picked.profile,
    // patch 是声明表里写的那一行（通常是相对仓库根的路径）。跨机器的只有它：
    // 控制面在 Windows、节点在 macOS，绝对路径过去了必然找不到文件。
    patch: picked.patch,
    patch_abs: picked.patch_abs,
    capabilities: picked.capabilities,
    reason,
  };
}

/**
 * 计划级校验：把 selectAgent 的错收集起来，供 ap validate / 编排器开跑前拒绝。
 * 返回 [{ path, message }]，空数组即通过。
 */
export function checkAgents(tasks, registry) {
  const errors = [];
  for (const t of tasks) {
    try {
      selectAgent(t, registry);
    } catch (err) {
      errors.push({ path: '/tasks/' + (t.id || t.task_id || '?') + '/agent', message: String((err && err.message) || err) });
    }
  }
  return errors;
}

/**
 * 把选择结果钉在任务上（一次性，之后 status/debug/台账看到的是同一个答案）。
 * 返回被赋值的任务数。调用前应先 checkAgents，这里不再抛错。
 */
export function applyAgents(tasks, registry) {
  let n = 0;
  for (const t of tasks) {
    const r = selectAgent(t, registry);
    t._agent = r.name;
    t._agent_profile = r.profile;
    t._agent_patch = r.patch_abs;
    t._agent_reason = r.reason;
    n += 1;
  }
  return n;
}
