#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
agent-protocol / semantic engine (Python side)

与 semantic.mjs 逐行对齐的镜像实现。两端读同一份 schemas/*.json 与 semantics.json，
所以改协议只改数据，不改代码；改代码必须两边一起改，parity 测试会抓住不一致。

只做三件事：validate / normalize / classify。不做路由、调度、状态推进、IO。
"""

import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
PROTOCOL_VERSION = "1.0.0"

_SCHEMAS = {}
_SEMANTICS = {"value": None}


def _schema_file(name):
    """把 "task" 或 "dsh://agent-protocol/task/1.0.0" 都映射到 schemas/<kind>.schema.json。"""
    m = re.match(r"^dsh://[^/]+/([A-Za-z0-9_]+)/[^/]+$", str(name))
    return os.path.join(HERE, "schemas", (m.group(1) if m else name) + ".schema.json")


def load_schema(name):
    if name in _SCHEMAS:
        return _SCHEMAS[name]
    path = _schema_file(name)
    with open(path, "r", encoding="utf-8") as fh:
        doc = json.load(fh)
    _SCHEMAS[name] = doc
    _SCHEMAS[doc["$id"]] = doc
    return doc


def semantics():
    if _SEMANTICS["value"] is None:
        path = os.path.join(HERE, "semantics.json")
        with open(path, "r", encoding="utf-8") as fh:
            _SEMANTICS["value"] = json.load(fh)
    return _SEMANTICS["value"]


def _is_object(v):
    return isinstance(v, dict)


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _is_number(v):
    return (isinstance(v, (int, float)) and not isinstance(v, bool)
            and v == v and v not in (float("inf"), float("-inf")))


TYPE_CHECKS = {
    "object": _is_object,
    "array": lambda v: isinstance(v, list),
    "string": lambda v: isinstance(v, str),
    "integer": _is_int,
    "number": _is_number,
    "boolean": lambda v: isinstance(v, bool),
}


def _pointer(parts):
    if not parts:
        return ""
    out = []
    for p in parts:
        out.append(str(p).replace("~", "~0").replace("/", "~1"))
    return "/" + "/".join(out)


def _resolve_ref(ref):
    return load_schema(ref)


def validate_value(schema, value, parts=None, errors=None):
    if parts is None:
        parts = []
    if errors is None:
        errors = []
    if not isinstance(schema, dict):
        return errors
    if "$ref" in schema:
        return validate_value(_resolve_ref(schema["$ref"]), value, parts, errors)

    at = _pointer(parts)
    if isinstance(schema.get("anyOf"), list):
        # 命中任一支即通过；全不中只报一条（与 Node 侧同一口径）。
        if not any(not validate_value(sub, value, parts, []) for sub in schema["anyOf"]):
            errors.append({"path": at, "code": "anyOf",
                           "message": "must match one of " + json.dumps(schema["anyOf"], ensure_ascii=False, separators=(",", ":"))})
            return errors
    stype = schema.get("type")
    if stype and stype in TYPE_CHECKS and not TYPE_CHECKS[stype](value):
        errors.append({"path": at, "code": "type", "message": "expected " + stype})
        return errors
    if "enum" in schema and value not in schema["enum"]:
        errors.append({"path": at, "code": "enum",
                       "message": "must be one of " + json.dumps(schema["enum"], ensure_ascii=False, separators=(",", ":"))})
    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            errors.append({"path": at, "code": "minLength", "message": "shorter than " + str(schema["minLength"])})
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append({"path": at, "code": "maxLength", "message": "longer than " + str(schema["maxLength"])})
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append({"path": at, "code": "pattern", "message": "does not match /" + schema["pattern"] + "/"})
    if _is_number(value):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append({"path": at, "code": "minimum", "message": "below " + str(schema["minimum"])})
        if "maximum" in schema and value > schema["maximum"]:
            errors.append({"path": at, "code": "maximum", "message": "above " + str(schema["maximum"])})
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append({"path": at, "code": "minItems", "message": "needs at least " + str(schema["minItems"])})
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append({"path": at, "code": "maxItems", "message": "at most " + str(schema["maxItems"])})
        if "items" in schema:
            for i, item in enumerate(value):
                validate_value(schema["items"], item, parts + [i], errors)
    if _is_object(value):
        for key in schema.get("required") or []:
            if key not in value:
                errors.append({"path": at + "/" + key, "code": "required", "message": "missing"})
        props = schema.get("properties") or {}
        for key, child in value.items():
            if key in props:
                validate_value(props[key], child, parts + [key], errors)
            elif schema.get("additionalProperties") is False:
                errors.append({"path": at + "/" + key, "code": "additionalProperties", "message": "unknown field"})
    return errors


TRIM_FIELDS = ("prompt",)


def normalize_value(schema, value, field_name=None):
    """补默认值 + 固定 key 顺序：schema 声明顺序在前，其余按字母序。"""
    if not isinstance(schema, dict):
        return value
    if "$ref" in schema:
        return normalize_value(_resolve_ref(schema["$ref"]), value, field_name)

    if _is_object(value):
        props = schema.get("properties") or {}
        out = {}
        for key, child in props.items():
            if key in value:
                out[key] = normalize_value(child, value[key], key)
            elif isinstance(child, dict) and "default" in child:
                out[key] = child["default"]
        for key in sorted(k for k in value.keys() if k not in props):
            out[key] = value[key]
        return out
    if isinstance(value, list):
        if "items" in schema:
            return [normalize_value(schema["items"], item, field_name) for item in value]
        return list(value)
    if isinstance(value, str) and field_name in TRIM_FIELDS:
        return value.strip()
    return value


def parse(kind, raw, strict=True):
    """返回 {"ok": bool, "value": any, "errors": [...], "warnings": [...]}

    strict=True  出站：自己发的东西必须完全合规，未知字段即错。
    strict=False 入站：别人发的东西，未知字段记 warning 而非拒绝。
    """
    schema = _SCHEMAS.get(kind) or load_schema(kind)

    subject = raw
    if kind == "task" and _is_object(subject) and isinstance(subject.get("prompt"), str):
        subject = dict(subject)
        subject["prompt"] = subject["prompt"].strip()

    errors = validate_value(schema, subject)
    warnings = []
    accepted = not errors

    if not accepted and not strict:
        structural = [e for e in errors if e["code"] != "additionalProperties"]
        if not structural:
            accepted = True
            warnings = [e["path"] + " " + e["message"] for e in errors]
            errors = []

    value = normalize_value(schema, subject) if accepted else None

    if kind == "event" and accepted:
        known = set(semantics().get("event_types") or [])
        patterns = [re.compile(p) for p in (semantics().get("event_type_patterns") or [])]
        etype = value.get("type")
        if etype not in known and not any(p.search(etype or "") for p in patterns):
            errors.append({"path": "/type", "code": "event_type",
                           "message": "not a declared event type: " + str(etype)})
            accepted = False
            value = None

    return {"ok": accepted, "value": value, "errors": errors, "warnings": warnings}


class ProtocolViolation(Exception):
    def __init__(self, kind, errors):
        self.kind = kind
        self.protocol_errors = errors
        super().__init__(kind + " rejected: " + "; ".join(e["path"] + " " + e["message"] for e in errors))


def assert_valid(kind, raw, strict=True):
    r = parse(kind, raw, strict=strict)
    if not r["ok"]:
        raise ProtocolViolation(kind, r["errors"])
    return r["value"]


def classify_error(text):
    hay = str(text or "").lower()
    for rule in semantics()["error_classes"]:
        for pat in rule["patterns"]:
            if pat in hay:
                return {"error_class": rule["class"], "retryable": rule["retryable"], "matched": pat}
    d = semantics()["error_class_default"]
    return {"error_class": d["class"], "retryable": d["retryable"], "matched": None}


def can_transition(frm, to):
    st = semantics()["status"]
    if frm not in st:
        return {"ok": False, "reason": "unknown status " + str(frm)}
    if to not in st:
        return {"ok": False, "reason": "unknown status " + str(to)}
    if st[frm]["terminal"]:
        return {"ok": False, "reason": frm + " is terminal"}
    if to not in st[frm]["next"]:
        return {"ok": False, "reason": frm + " -> " + to + " not allowed (allowed: " + ",".join(st[frm]["next"]) + ")"}
    return {"ok": True, "reason": ""}


def is_terminal(status):
    info = semantics()["status"].get(status)
    return bool(info and info["terminal"])


def backoff_ms(attempt, rng=None):
    import random as _random
    r = semantics()["retry"]
    base = min(r["max_ms"], r["base_ms"] * (2 ** max(0, attempt - 1)))
    pick = rng.random() if rng is not None else _random.random()
    return int(base + int(pick * int(base * r["jitter_ratio"])))


if __name__ == "__main__":
    import sys
    payload = sys.stdin.read()
    kind = sys.argv[1] if len(sys.argv) > 1 else "task"
    print(json.dumps(parse(kind, json.loads(payload)), ensure_ascii=False, indent=2))
