/**
 * 冷启动 $ref 测试：只加载 plan，让它在没有任何前置缓存的情况下解析 $ref -> task。
 * 这条曾经真出过问题：loadSchema 只按文件名找文件，$ref 里是 dsh:// 的 id。
 */
import { readFileSync } from "node:fs";
import { parse } from "../semantic.mjs";

const plan = JSON.parse(readFileSync(new URL("./fixtures/cold-plan.json", import.meta.url), "utf8"));
const res = parse("plan", plan, { strict: true });
if (!res.ok) {
  console.log("REF_FAIL " + JSON.stringify(res.errors));
  process.exit(1);
}
const t = res.value.tasks[0];
console.log("REF_OK " + t.task_id + " runtime=" + t.runtime + " max_attempts=" + t.max_attempts);
