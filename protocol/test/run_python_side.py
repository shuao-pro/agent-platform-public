#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""读 corpus.json，用 semantic.py 逐个解析，输出与 JS 侧同构的结果数组。"""
import json, os, importlib.util

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
spec = importlib.util.spec_from_file_location("semantic", os.path.join(ROOT, "semantic.py"))
semantic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(semantic)

with open(os.path.join(HERE, "fixtures", "corpus.json"), "r", encoding="utf-8") as fh:
    corpus = json.load(fh)

out = []
for case in corpus:
    r = semantic.parse(case["kind"], case["input"], strict=case.get("strict", True))
    out.append({
        "name": case["name"],
        "ok": r["ok"],
        "value": r["value"],
        "errors": r["errors"],
        "warnings": r["warnings"],
    })
print(json.dumps(out, ensure_ascii=False))
