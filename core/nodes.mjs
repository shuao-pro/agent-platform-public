/**
 * 节点清单（nodes.json）—— 控制面与执行节点共读的一份配置。
 *
 * 以前这件事是散的：控制面读 GW_URL/GW_TOKEN 环境变量，执行节点读
 * DSH_GATEWAY_ALLOW 白名单，两边各写各的地址，谁改了内网 IP 都要两边一起改，
 * 而且默认值里写着某个具体的局域网地址和一枚真实令牌。默认值等于「出厂配置」，
 * 出厂配置里带着某个人的局域网地址，说明配置没有归属。
 *
 * 现在只有一处：nodes.json。
 *   {
 *     "version": 1,
 *     "self": "mac-mini",
 *     "nodes": {
 *       "mac-mini": {
 *         "url":  "https://mac-mini.local:8800",
 *         "wire": "https://mac-mini.local:8767",
 *         "ca":   "certs/ca.pem",
 *         "pin":  "<sha256 hex>",
 *         "token_env": "GW_TOKEN",
 *         "bind": "0.0.0.0",
 *         "port": 8800,
 *         "allow": ["<control-plane-ip>"]
 *       }
 *     }
 *   }
 *
 * 三条约定：
 *   1. 环境变量永远盖得住文件（临时指向另一台机器时不必改文件）。
 *   2. 文件里不写令牌，只写 token_env 指到哪一枚；真写在文件里的 token 也接受，
 *      但 ap doctor 会警告（文件可能被提交）。
 *   3. 文件不存在不是错误 —— 单机跑的时候没有清单也应该能起。
 */

import fs from 'node:fs';
import path from 'node:path';
import { AGENT_HOME } from './paths.mjs';
import { str, int, csv } from './config.mjs';

export function nodesPath() {
  return str('DSH_NODES_FILE', path.join(AGENT_HOME, 'nodes.json'));
}

/** 读清单。解析失败要报出来，不能当成「没配置」。 */
export function loadNodes(file) {
  const p = file || nodesPath();
  if (!fs.existsSync(p)) return { file: p, exists: false, error: null, doc: null };
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return { file: p, exists: true, error: 'nodes.json 解析失败: ' + (e.message || e), doc: null };
  }
  if (!doc || typeof doc !== 'object' || typeof doc.nodes !== 'object' || !doc.nodes) {
    return { file: p, exists: true, error: 'nodes.json 缺少 nodes 对象', doc: null };
  }
  return { file: p, exists: true, error: null, doc };
}

/** 清单里的相对路径按清单所在目录解释（证书通常就放在旁边）。 */
function resolveIn(baseDir, p) {
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

/** 名字对应的节点条目；没写名字时用 doc.self。 */
export function findNode(doc, name) {
  if (!doc || !doc.nodes) return null;
  const key = name || doc.self;
  if (!key) return null;
  return doc.nodes[key] ? { name: key, entry: doc.nodes[key] } : null;
}

/**
 * 执行节点视角：我是谁、监听在哪、放行谁。
 * 全部是「环境变量 > nodes.json > 旧默认值」，所以旧部署不改也能跑。
 */
export function selfNode(file) {
  const st = loadNodes(file);
  if (st.error) throw Object.assign(new Error(st.error), { code: 'nodes_config_invalid' });
  const hit = findNode(st.doc, str('DSH_NODE'));
  return hit ? Object.assign({ file: st.file, dir: path.dirname(st.file) }, hit) : null;
}

 /**
 * 控制面视角：连哪台、用哪枚令牌、信哪张证书。
 * 环境变量逐项覆盖条目，条目逐项覆盖内建默认值。
 */
export function controlNode(name, file) {
  const st = loadNodes(file);
  if (st.error) throw Object.assign(new Error(st.error), { code: 'nodes_config_invalid' });
  const hit = findNode(st.doc, name || str('GW_NODE'));
  const dir = st.file ? path.dirname(st.file) : process.cwd();
  const entry = hit ? hit.entry : {};

  const envToken = str('GW_TOKEN');
  const tokenEnvName = entry.token_env || '';
  const fromEnvName = tokenEnvName ? str(tokenEnvName) : '';
  const token = envToken || fromEnvName || entry.token || '';

  const url = str('GW_URL') || entry.url || 'http://127.0.0.1:8800';
  const wire = str('WIRE_URL') || str('DSH_WIRE_URL') || entry.wire || '';
  const ca = str('GW_CA') || str('DSH_TLS_CA') || resolveIn(dir, entry.ca);
  const pin = str('GW_PIN') || entry.pin || '';
  const cert = str('GW_CLIENT_CERT') || resolveIn(dir, entry.cert);
  const key = str('GW_CLIENT_KEY') || resolveIn(dir, entry.key);

  const warnings = [];
  // 没清单也没令牌 = 单机跑本地计划，这不是问题；配了清单还缺令牌才是问题。
  if (!token && st.exists) warnings.push('没有令牌（GW_TOKEN 或 nodes.json 的 token_env 都没给）');
  if (entry.token && !tokenEnvName) warnings.push('nodes.json 里直接写了 token，建议改成 token_env');
  if (/^https:/.test(url) && !ca && !pin && !process.env.GW_INSECURE) {
    warnings.push('节点是 https，但既没有 ca 也没有 pin：自签证书会握手失败（cert_untrusted）');
  }
  if (process.env.GW_INSECURE) warnings.push('GW_INSECURE=1：不校验证书，链路上任何人可冒充节点');

  return {
    file: st.file,
    exists: st.exists,
    name: hit ? hit.name : null,
    url,
    wire,
    token,
    tokenSource: envToken ? 'GW_TOKEN' : fromEnvName ? tokenEnvName : entry.token ? 'nodes.json' : 'none',
    ca,
    pin,
    cert,
    key,
    bind: str('DSH_GATEWAY_BIND') || entry.bind || '0.0.0.0',
    port: int('DSH_GATEWAY_PORT', int('DSH_AGENT_PORT', entry.port || 8800)),
    // 白名单的默认值只放本机：跨机必须显式放行（部署脚本会打印要放行谁）。
    allow: (csv('DSH_GATEWAY_ALLOW') || []).length
      ? csv('DSH_GATEWAY_ALLOW')
      : Array.isArray(entry.allow) && entry.allow.length
        ? entry.allow
        : ['127.0.0.1', '::1'],
    warnings,
  };
}

/** 给客户端用的 TLS 覆盖项（core/http.mjs 的 opts.tls）。 */
export function tlsOf(conf) {
  const o = {};
  if (conf.ca) o.ca = conf.ca;
  if (conf.cert) o.cert = conf.cert;
  if (conf.key) o.key = conf.key;
  return o;
}
