#!/usr/bin/env node
/**
 * agent-protocol / semantic engine (JS side)
 * ==========================================
 * 唯一的「规范语义器」入口。它做三件事，且只做这三件事：
 *   1. validate  —— 一份文档对不对（结构化错误，带 JSON Pointer 路径）
 *   2. normalize —— 补默认值、定 key 顺序，让两端产出逐字节相同的对象
 *   3. classify  —— 把一段失败文本归到唯一一个 error_class，并给出能否重试
 *
 * 它不做：路由、调度、状态推进、IO。那些是 L1/L3 的事（见 ARCHITECTURE.md）。
 *
 * 支持的 JSON Schema 子集（刻意很小，Python 侧要能逐行对齐）：
 *   type / properties / required / additionalProperties / enum / items
 *   minItems / maxItems / minLength / maxLength / pattern / minimum / maximum
 *   default / $ref（仅 dsh:// 内部 id）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROTOCOL_VERSION = "1.0.0";

const schemaCache = new Map();

/**
 * 把 "task" 或 "dsh://agent-protocol/task/1.0.0" 都映射到 schemas/<kind>.schema.json。
 * 之前只按文件名找，所以 $ref 只有在目标 schema 刚好已被缓存时才解析得到
 * （parity 测试碰巧先加载了 task 才没暴露）。
 */
function schemaFile(name) {
  const m = String(name).match(/^dsh:\/\/[^/]+\/([A-Za-z0-9_]+)\/[^/]+$/);
  return path.join(HERE, "schemas", (m ? m[1] : name) + ".schema.json");
}

export function loadSchema(name) {
  if (schemaCache.has(name)) return schemaCache.get(name);
  const doc = JSON.parse(fs.readFileSync(schemaFile(name), "utf8"));
  schemaCache.set(name, doc);
  schemaCache.set(doc.$id, doc);
  return doc;
}

const semanticsCache = { value: null };
export function semantics() {
  if (!semanticsCache.value) {
    semanticsCache.value = JSON.parse(fs.readFileSync(path.join(HERE, "semantics.json"), "utf8"));
  }
  return semanticsCache.value;
}

/* ---------------------------------------------------------------- validate */

const TYPE_CHECKS = {
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  string: (v) => typeof v === "string",
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
};

function pointer(parts) {
  return parts.length === 0 ? "" : "/" + parts.map((p) => String(p).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");
}

function resolveRef(ref) {
  return loadSchema(ref);
}

/**
 * @returns {{path:string, code:string, message:string}[]}
 */
export function validateValue(schema, value, parts = [], errors = []) {
  if (!schema || typeof schema !== "object") return errors;
  if (schema.$ref) return validateValue(resolveRef(schema.$ref), value, parts, errors);

  const at = pointer(parts);
  // anyOf 是「几种合法形状之一」，不是「全部都要满足」。命中任一支即通过；
  // 全都不中只报一条——把每个分支的报错都堆出来，读起来像三倍的错误。
  if (Array.isArray(schema.anyOf)) {
    const pass = schema.anyOf.some((sub) => validateValue(sub, value, parts, []).length === 0);
    if (!pass) {
      errors.push({ path: at, code: "anyOf", message: "must match one of " + JSON.stringify(schema.anyOf) });
      return errors;
    }
  }
  if (schema.type && TYPE_CHECKS[schema.type] && !TYPE_CHECKS[schema.type](value)) {
    errors.push({ path: at, code: "type", message: "expected " + schema.type });
    return errors; // 类型不对，后续约束无意义
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push({ path: at, code: "enum", message: "must be one of " + JSON.stringify(schema.enum) });
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({ path: at, code: "minLength", message: "shorter than " + schema.minLength });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push({ path: at, code: "maxLength", message: "longer than " + schema.maxLength });
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push({ path: at, code: "pattern", message: "does not match /" + schema.pattern + "/" });
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({ path: at, code: "minimum", message: "below " + schema.minimum });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({ path: at, code: "maximum", message: "above " + schema.maximum });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({ path: at, code: "minItems", message: "needs at least " + schema.minItems });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({ path: at, code: "maxItems", message: "at most " + schema.maxItems });
    }
    if (schema.items) value.forEach((item, i) => validateValue(schema.items, item, parts.concat(i), errors));
  }
  if (TYPE_CHECKS.object(value)) {
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push({ path: at + "/" + key, code: "required", message: "missing" });
    }
    const props = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      if (props[key]) {
        validateValue(props[key], child, parts.concat(key), errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: at + "/" + key, code: "additionalProperties", message: "unknown field" });
      }
    }
  }
  return errors;
}

/* --------------------------------------------------------------- normalize */

const TRIM_FIELDS = new Set(["prompt"]);

/** 带字段名上下文的 normalize（trim 规则需要知道字段名）。 */
function normalizeNode(schema, value, fieldName) {
  if (!schema || typeof schema !== "object") return value;
  if (schema.$ref) return normalizeNode(resolveRef(schema.$ref), value, fieldName);
  if (TYPE_CHECKS.object(value)) {
    const props = schema.properties || {};
    const out = {};
    for (const [key, child] of Object.entries(props)) {
      if (key in value) out[key] = normalizeNode(child, value[key], key);
      else if (child && child.default !== undefined) out[key] = child.default;
    }
    const extras = Object.keys(value).filter((k) => !(k in props)).sort();
    for (const key of extras) out[key] = value[key];
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (schema.items ? normalizeNode(schema.items, item, fieldName) : item));
  }
  if (typeof value === "string" && fieldName && TRIM_FIELDS.has(fieldName)) return value.trim();
  return value;
}

/* ------------------------------------------------------------------- parse */

/**
 * @param {"task"|"plan"|"execution"|"event"|"result"} kind
 * @param {any} raw
 * @param {{strict?:boolean}} [opts] strict=true（默认）：出站前校验，未知字段即错。
 *                                    strict=false：入站校验，未知字段保留并记为 warning。
 */
export function parse(kind, raw, opts = {}) {
  const strict = opts.strict !== false;
  const schema = loadSchema(kind);
  if (schema === undefined) throw new Error("unknown protocol kind: " + kind);

  // prompt 先 trim 再校验：纯空白 prompt 在语义上等于没给。
  let subject = raw;
  if (kind === "task" && TYPE_CHECKS.object(subject) && typeof subject.prompt === "string") {
    subject = { ...subject, prompt: subject.prompt.trim() };
  }

  let errors = validateValue(schema, subject);
  let warnings = [];
  let accepted = errors.length === 0;

  // relaxed 只宽容 unknown field：其余结构性错误照旧拒绝。
  if (!accepted && !strict) {
    const structural = errors.filter((e) => e.code !== "additionalProperties");
    if (structural.length === 0) {
      accepted = true;
      warnings = errors.map((e) => e.path + " " + e.message);
      errors = [];
    }
  }

  let value = accepted ? normalizeNode(schema, subject, null) : undefined;

  if (kind === "event" && accepted) {
    const known = new Set(semantics().event_types);
    const patterns = (semantics().event_type_patterns || []).map((p) => new RegExp(p));
    if (!known.has(value.type) && !patterns.some((re) => re.test(value.type))) {
      errors.push({ path: "/type", code: "event_type", message: "not a declared event type: " + value.type });
      accepted = false;
      value = undefined;
    }
  }

  return { ok: accepted, value, errors, warnings };
}

/** 校验并返回；失败抛 ProtocolViolation（带 protocolErrors）。
 *  strict=true 用于出站（自己发的东西必须完全合规）；
 *  strict=false 用于入站（别人发的东西，未知字段记 warning 而非拒绝）。 */
export function assert(kind, raw, opts) {
  const r = parse(kind, raw, opts);
  if (!r.ok) {
    const err = new Error(kind + " rejected: " + r.errors.map((e) => e.path + " " + e.message).join("; "));
    err.code = "protocol_violation";
    err.protocolErrors = r.errors;
    throw err;
  }
  return r.value;
}

/* ---------------------------------------------------------------- classify */

/**
 * 把失败文本归到唯一一个 error_class。规则表在 semantics.json，两端共用。
 * @returns {{error_class:string, retryable:boolean, matched:string|null}}
 */
export function classifyError(text) {
  const hay = String(text || "").toLowerCase();
  for (const rule of semantics().error_classes) {
    for (const pat of rule.patterns) {
      if (hay.includes(pat)) return { error_class: rule.class, retryable: rule.retryable, matched: pat };
    }
  }
  const d = semantics().error_class_default;
  return { error_class: d.class, retryable: d.retryable, matched: null };
}

/**
 * 状态机守卫：这次跃迁允许吗。只查表，不含业务判断。
 */
export function canTransition(from, to) {
  const st = semantics().status;
  if (!st[from]) return { ok: false, reason: "unknown status " + from };
  if (!st[to]) return { ok: false, reason: "unknown status " + to };
  if (st[from].terminal) return { ok: false, reason: from + " is terminal" };
  if (!st[from].next.includes(to)) return { ok: false, reason: from + " -> " + to + " not allowed (allowed: " + st[from].next.join(",") + ")" };
  return { ok: true, reason: "" };
}

export function isTerminal(status) {
  return Boolean(semantics().status[status]?.terminal);
}

export function backoffMs(attempt) {
  const r = semantics().retry;
  const base = Math.min(r.max_ms, r.base_ms * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = Math.floor(Math.random() * Math.floor(base * r.jitter_ratio));
  return base + jitter;
}
