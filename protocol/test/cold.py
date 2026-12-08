"""冷启动 $ref 测试的 Python 侧：与 cold.mjs 必须给出同一条输出。"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import semantic  # noqa: E402

with open(os.path.join(HERE, "fixtures", "cold-plan.json"), "r", encoding="utf-8") as fh:
    plan = json.load(fh)

res = semantic.parse("plan", plan, strict=True)
if not res["ok"]:
    print("REF_FAIL " + json.dumps(res["errors"]))
    sys.exit(1)
t = res["value"]["tasks"][0]
print("REF_OK %s runtime=%s max_attempts=%s" % (t["task_id"], t["runtime"], t["max_attempts"]))
