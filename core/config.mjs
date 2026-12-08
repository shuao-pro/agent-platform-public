/**
 * 统一配置入口。
 *
 * 两端所有服务都只从这里读环境变量，默认值集中一处。规则：
 * 空字符串等同于未设置（plist 里留空不会变成 0 或 undefined）。
 */

import os from 'node:os';
import path from 'node:path';

function raw(name) {
  const v = process.env[name];
  return v === undefined || v === '' ? undefined : v;
}

export function str(name, def) {
  const v = raw(name);
  return v === undefined ? def : v;
}

export function int(name, def) {
  const v = raw(name);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new Error(name + ' 必须是数字，当前是 ' + JSON.stringify(v));
  }
  return Math.trunc(n);
}

export function bool(name, def) {
  const v = raw(name);
  if (v === undefined) return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

export function csv(name, def) {
  const v = raw(name);
  if (v === undefined) return def;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

export function home(...parts) {
  return path.join(os.homedir(), ...parts);
}

/** 节点数据根目录，默认 ~/AgentPlatform */
export function agentHome() {
  return path.resolve(str('DSH_AGENT_HOME', home('AgentPlatform')));
}
