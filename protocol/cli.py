#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""agent-protocol 的命令行（Python 侧）。

    uv run protocol/cli.py check orchestrator/plans/demo-pipeline.json
    uv run protocol/cli.py classify "gateway 502 bad gateway"
    uv run protocol/cli.py transition running verifying

为什么会有它：协议层本来就有两套实现（semantic.mjs / semantic.py，parity 测试逐字节对齐）。
以前 Python 那套只能在测试里被调用（run_python_side.py），等于「实现了但用不上」——
想用它校验一份计划，还得先装 Node。这里只是给它补一个入口，零依赖、零构建。

边界：**只做 L2**。结构校验、归一化、错误分类、状态机判定都是协议层的事；
计划的拓扑（重复 id / 悬空依赖 / 环）是 L1 用 core/plan.mjs 判的，这里刻意不做——
同一个问题两个实现就会有两个答案，那是比多写代码更贵的事。
"""

import json
import os
import sys
import importlib.util

# Windows 控制台默认是 cp936：不显式转的话，管道里的中文会变成乱码，
# json.dumps 的非 ASCII 也会被转义成 \uXXXX。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_semantic():
    """同目录加载 semantic.py。以脚本运行和以包运行都要能找到它。"""
    spec = importlib.util.spec_from_file_location("semantic", os.path.join(HERE, "semantic.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


semantic = _load_semantic()

_LANG = "zh"


def T(zh, en):
    """就地双语：T(中文, English)。少写一边就是语法错误，不存在漏翻的句子。"""
    return en if _LANG == "en" else zh


def _normalize_lang(value, fallback="zh"):
    if value is None:
        return fallback
    s = str(value).strip().lower()
    if not s:
        return fallback
    if s.startswith("en"):
        return "en"
    if s.startswith("zh"):
        return "zh"
    return fallback


def _strip_lang_args(argv):
    """把 --lang/-L/--lang=x 从参数里摘出来（不改其余参数顺序）。"""
    out = []
    lang = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--lang", "-L"):
            lang = argv[i + 1] if i + 1 < len(argv) else None
            i += 2
            continue
        if a.startswith("--lang="):
            lang = a.split("=", 1)[1]
            i += 1
            continue
        out.append(a)
        i += 1
    return out, lang


def _pick_lang(lang_arg, env=None):
    """优先级：--lang > AP_LANG > LC_ALL/LC_MESSAGES/LANG > zh，前缀匹配（en_US.UTF-8 → en）。"""
    env = os.environ if env is None else env
    if lang_arg:
        return _normalize_lang(lang_arg)
    if env.get("AP_LANG"):
        return _normalize_lang(env.get("AP_LANG"))
    for key in ("LC_ALL", "LC_MESSAGES", "LANG"):
        value = env.get(key)
        if value:
            return _normalize_lang(value)
    return "zh"


def _usage():
    return T(
        """
agent-protocol —— 协议层的 Python 入口（只做 L2）

  用法: cli.py <动作> [参数]

  动作
    check <文件> [--kind K] [--loose] [--json]
        校验一份 JSON（默认按 plan 校验）。--loose 是入站语义：未知字段记警告而非拒绝
    classify <错误文本> [--json]
        按 semantics.json 的错误分类表给出 error_class / retryable / matched
    transition <状态> <状态> [--json]
        判定状态机是否允许这一步（终态不可离开）
    schema <kind>
        打印该 kind 的 schema 文件路径
    version [--json]
    help

  退出码: 0 通过 / 1 不通过 / 2 用法错误

  注: 计划的拓扑（重复 id / 悬空依赖 / 环）不在这里判——那是控制面的 core/plan.mjs。
      用 node bin/ap.mjs validate <计划> 做完整校验。
""",
        """
agent-protocol — Python entry to the protocol layer (L2 only)

  usage: cli.py <action> [args]

  actions
    check <file> [--kind K] [--loose] [--json]
        validate a JSON document (plan by default). --loose is inbound semantics: unknown fields warn instead of reject
    classify <error text> [--json]
        map text through semantics.json's error table to error_class / retryable / matched
    transition <from> <to> [--json]
        decide whether the state machine allows this step (terminal states have no exit)
    schema <kind>
        print the schema file path for that kind
    version [--json]
    help

  exit codes: 0 pass / 1 fail / 2 usage error

  note: plan topology (duplicate ids / dangling deps / cycles) is not judged here — that is core/plan.mjs in the control plane.
      use node bin/ap.mjs validate <plan> for the full check.
""",
    )

KINDS = ("plan", "task", "execution", "event", "result")


def _flag(argv, name):
    return name in argv


def _value(argv, name, default=None):
    for i, a in enumerate(argv):
        if a == name and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith(name + "="):
            return a.split("=", 1)[1]
    return default


def _words(argv):
    """去掉开关与开关的取值，剩下的就是位置参数。"""
    out = []
    skip = False
    for a in argv:
        if skip:
            skip = False
            continue
        if a in ("--kind",):
            skip = True
            continue
        if a.startswith("-"):
            continue
        out.append(a)
    return out


def cmd_check(argv):
    w = _words(argv)
    if not w:
        print(T("cli.py: check 需要文件路径", "cli.py: check needs a file path"), file=sys.stderr)
        return 2
    path = w[0]
    kind = _value(argv, "--kind", "plan")
    loose = _flag(argv, "--loose")
    as_json = _flag(argv, "--json")
    if kind not in KINDS:
        print(T("cli.py: 未知 kind %s（可选 %s）" % (kind, "/".join(KINDS)),
                "cli.py: unknown kind %s (choose %s)" % (kind, "/".join(KINDS))), file=sys.stderr)
        return 2
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    except FileNotFoundError:
        print(T("cli.py: 找不到文件 ", "cli.py: no such file ") + path, file=sys.stderr)
        return 2
    except json.JSONDecodeError as exc:
        print(T("cli.py: %s 不是合法 JSON — %s", "cli.py: %s is not valid JSON — %s") % (path, exc), file=sys.stderr)
        return 1

    res = semantic.parse(kind, doc, strict=not loose)
    if as_json:
        print(json.dumps({"ok": res["ok"], "kind": kind, "file": path,
                          "errors": res["errors"], "warnings": res["warnings"]},
                         ensure_ascii=False, indent=2))
    elif res["ok"]:
        warn = res["warnings"] or []
        suffix = T(", %d 条警告" % len(warn), ", %d warning(s)" % len(warn)) if warn else ""
        print("ok    %s  (%s%s)" % (path, kind, suffix))
        for wmsg in warn:
            print("        warning: " + wmsg)
    else:
        print("FAIL  %s  (%s)" % (path, kind))
        for e in res["errors"]:
            print("        %s %s" % (e.get("path") or "/", e.get("message")))
    if kind == "plan" and not as_json:
        print(T("      （拓扑未判：环/悬空依赖请用 node bin/ap.mjs validate " + path + "）",
                "      (topology not judged: use node bin/ap.mjs validate " + path + " for cycles/dangling deps)"))
    return 0 if res["ok"] else 1


def cmd_classify(argv):
    w = _words(argv)
    if not w:
        print(T("cli.py: classify 需要一段错误文本", "cli.py: classify needs some error text"), file=sys.stderr)
        return 2
    text = " ".join(w)
    res = semantic.classify_error(text)
    if _flag(argv, "--json"):
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print("class=%s retryable=%s matched=%s" % (res["error_class"], str(res["retryable"]).lower(), res["matched"]))
    return 0


def cmd_transition(argv):
    w = _words(argv)
    if len(w) < 2:
        print(T("cli.py: transition 需要 <从> <到>", "cli.py: transition needs <from> <to>"), file=sys.stderr)
        return 2
    res = semantic.can_transition(w[0], w[1])
    if _flag(argv, "--json"):
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(("ok    " if res["ok"] else "no    ") + w[0] + " -> " + w[1] + ("" if res["ok"] else "  (" + str(res.get("reason")) + ")"))
    return 0 if res["ok"] else 1


def cmd_schema(argv):
    w = _words(argv)
    if not w or w[0] not in KINDS:
        print(T("cli.py: schema 需要 kind（%s）" % "/".join(KINDS),
                "cli.py: schema needs a kind (%s)" % "/".join(KINDS)), file=sys.stderr)
        return 2
    print(semantic._schema_file(w[0]))
    return 0


def cmd_version(argv):
    import platform
    info = {
        "protocol": semantic.PROTOCOL_VERSION,
        "python": platform.python_version(),
        "kinds": list(KINDS),
        "root": HERE,
    }
    if _flag(argv, "--json"):
        print(json.dumps(info, ensure_ascii=False, indent=2))
    else:
        print("agent-protocol %s · python %s" % (info["protocol"], info["python"]))
        print("protocol dir " + HERE)
    return 0


COMMANDS = {
    "check": cmd_check,
    "classify": cmd_classify,
    "transition": cmd_transition,
    "schema": cmd_schema,
    "version": cmd_version,
}


def main(argv=None):
    global _LANG
    raw = list(sys.argv[1:] if argv is None else argv)
    rest, lang_arg = _strip_lang_args(raw)
    _LANG = _pick_lang(lang_arg)
    if not rest or rest[0] in ("-h", "--help"):
        print(_usage())
        return 0
    cmd, args = rest[0], rest[1:]
    if cmd.startswith("-"):
        # 全局开关（如 --json）允许写在动作前：动作是第一个不以 - 开头的参数。
        for i, a in enumerate(rest):
            if not a.startswith("-"):
                cmd, args = a, rest[:i] + rest[i + 1:]
                break
    if cmd in ("help", "-h", "--help"):
        print(_usage())
        return 0
    fn = COMMANDS.get(cmd)
    if fn is None:
        print(T("cli.py: 未知动作 " + cmd, "cli.py: unknown action " + cmd), file=sys.stderr)
        print(T("    可用: " + ", ".join(sorted(COMMANDS)),
                "    available: " + ", ".join(sorted(COMMANDS))), file=sys.stderr)
        return 2
    return fn(args)


if __name__ == "__main__":
    sys.exit(main())
