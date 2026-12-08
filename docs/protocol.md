# 协议层（L2）
中文 | [English](./protocol.en.md)

协议层是这个仓库的**唯一事实源**：谁能怎么改任务状态、什么错误该重试、退避多久，全部在这里定义，控制面与执行节点只调用、不复制规则。

## 组成

| 文件 | 作用 |
| --- | --- |
| `schemas/task.schema.json` | 任务单元：`task_id` / `runtime` / `prompt` / `timeout_s` / `depends_on` / `isolate` / `expect` … 封闭（`additionalProperties:false`） |
| `schemas/plan.schema.json` | 计划：`plan_id` / `max_concurrency` / `max_runtime_s` / `tasks[]`，任务内引用 `task` |
| `schemas/execution.schema.json` | 一次执行：`execution_id` / `task_id` / `attempt` / `status` / 时间戳 |
| `schemas/event.schema.json` | 事件：`event_id`（形如 `node_id#seq`）/ `type` / `ts` / `payload` |
| `schemas/result.schema.json` | 结果：`status` / `output` / `error_class` / `retryable` / `duration_ms` |
| `semantics.json` | 状态机、18 种事件类型、错误四分类、重试参数 |
| `semantic.mjs` / `semantic.py` | 双实现：`parse` / `validateValue` / `classifyError` / `canTransition` / `backoffMs` |
| `boundaries.json` | 六层归属 + 28 条边界规则（哪层可以引用哪层，含「验收判定只在控制面」「SSE 帧只在一处定义」「`git worktree` 只在一处出现」） |

schema 的 `$id` 是**协议命名空间**（`dsh://agent-protocol/task/1.0.0`），不跟随仓库目录变化；实现按 `dsh://agent-protocol/<kind>/<version>` 解析 `$ref`。

## 状态机

```
PENDING → QUEUED → RUNNING → (VERIFYING) → SUCCEEDED
                      │  ↘ SUSPECT（心跳丢失，不等于失败）
                      ↘ FAILED → RETRYING → QUEUED
任意非终态 → CANCELLED
```

### VERIFYING 是两个所有者

`VERIFYING` 由**节点**进入（工作跑完了），由**控制面**判定后离开（验收通过/不通过）：

```
节点：   running ──(跑完, 且声明了 expect)──▶ verifying                进入者是节点
控制面： verifying ──(跑谓词判定)──▶ POST /resolve_verification        离开者是控制面
节点：   verifying ──(收到结论)──▶ completed | failed                  执行者仍是节点
```

- `verifying.owner = control`（语义里定义的是**谁有权推进它离开**，不是谁写入了这个状态）。
- `verifying.terminal = false`：它不是终态，下游不会因此放行。
- `verifying.next = [completed, failed]`：别的状态一律不接受。
- 没有声明 `expect` / `expect_regex` 的任务直接 `running → completed`，不经过此态（省一次往返）。
- 判定失败记为 `semantic` / `retryable=0`；重试与否只看计划的 `retry_on_validation`。
- 重复回写不翻案：节点对非 `verifying` 的任务返回 `already_resolved`。

对应事件：`task.verifying`（节点发，负载含 `duration_ms` / `awaiting:"control"`）与随后的 `task.completed` / `task.failed`（含 `verified:true` / `reason`）。

## 事件传输

事件通过 `GET /events?since=<seq>` 以 `text/event-stream` 送给控制面。

- `id` 字段 = 事件的 `seq`（节点内单调递增），客户端据此去重与续传。
- `event` 字段 = 事件 `type`。
- `data` 字段 = 完整事件对象（`seq` / `task_id` / `ts` / `type` / `payload` / `event_id`）。
- `since=latest` 表示只订阅从现在起的事件；数字表示「只要 seq 大于它的」。
- 服务端每 15s 发一个 `: hb` 注释当心跳；客户端 45s 收不到任何字节即判定流已死。
- 流里有两种控制帧（不交付业务回调）：`stream.open`（握手，带服务端解析出的起始游标）与 `stream.error`（回放失败）。

## 任务的 `isolate` 字段

`isolate: boolean`（默认 `false`）声明「这次执行必须在独立工作树里跑」。协议只定义这个**意图**，不定义实现——建树、命名、回收都在 L4（`core/worktree.mjs`），控制面与节点共用同一份。

三条契约：

- `isolate` 只有 `true` / `false`。字符串 `"true"` 会被 schema 拒（`task-isolate-not-bool` 用例），不允许静默解释——「以为是隔离其实没有」比不隔离更危险。
- 建不出工作树时，任务**失败**并带 `worktree_unavailable`。协议把它归为 `semantic` 且不可重试：同一次输入重试会得到同一个结果。
- 隔离的产物**不自动合并**。协议里没有 merge 动作，也没有 Integration 状态；分支归人处置。

## 错误分类（决定是否重试）

| error_class | 例子 | 默认重试 |
| --- | --- | --- |
| `timeout` | 运行超时、ACP 回合超时 | 是 |
| `network` | 连接被拒、TLS 失败、网关 5xx | 是 |
| `tool` | 命令退出码非 0、文件不存在 | 是 |
| `semantic` | 参数/计划校验失败、模型答非所问 | **否**（计划可 `retry_on_validation:true` 覆盖） |
| `unknown` | 无法归因 | 是 |

## 退避

`delay = min(max_ms, base_ms × 2^(attempt-1)) × (1 + jitter)`，默认 `base_ms=2000`、`max_ms=20000`、`max_attempts=3`、`jitter=0.5`。

## 一致性要求

`semantic.mjs` 与 `semantic.py` 必须给出**逐字节相同**的结果。`test/parity.mjs` 用 31 条用例 + 1 条冷启动引用（含冷启动 `$ref` 解析）双跑比对：

```bash
node protocol/test/parity.mjs     # 期望 32/32 identical across JS and Python, cold-ref ok
node protocol/check-boundaries.mjs # 期望 104 assertions hold / 0 violation
node orchestrator/test/verifying.mjs # 期望 8 assertions hold（验收态回归）
```

改协议的正确姿势：先改 `schemas/` 与 `semantics.json`，再同步两个实现，最后跑上面两条命令。
