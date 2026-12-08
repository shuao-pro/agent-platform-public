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
| `boundaries.json` | 六层归属 + 38 条边界规则（哪层可以引用哪层，含「验收判定只在控制面」「SSE 帧只在一处定义」「`git worktree` 只在一处出现」） |

schema 的 `$id` 是**协议命名空间**（`dsh://agent-protocol/task/1.0.0`），不跟随仓库目录变化；实现按 `dsh://agent-protocol/<kind>/<version>` 解析 `$ref`。

`runtime` 是**开放集合**：五个内置值（`auto` / `dsh_next` / `shell` / `local_dsh` / `local_shell`）之外，
任何形如 `cli:<name>` 的值都属于「外部 CLI 助手」（`^cli:[a-z][a-z0-9_]{1,31}# 协议层（L2）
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
| `boundaries.json` | 六层归属 + 38 条边界规则（哪层可以引用哪层，含「验收判定只在控制面」「SSE 帧只在一处定义」「`git worktree` 只在一处出现」） |

）。schema 用 `anyOf`
表达这件事，所以接一个新的 CLI 不用改协议——协议只约定「它长什么样」，不约定「有哪些 CLI」。

## 状态机

```
PENDING → QUEUED → RUNNING → (VERIFYING) → SUCCEEDED
                      │  ↘ SUSPECT（心跳丢失，不等于失败）
                      ↘ FAILED → RETRYING → QUEUED
任意非终态 → CANCELLED
任意非终态 → ORPHANED（失联超预算且取消也要不回来：不知道，不冒充失败）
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

## 失联之后怎么办（升级阶梯）

失联不等于失败：活可能还在节点上跑，重试等于把同一份副作用再放一遍。但「无限等」也不行——节点失联就没人推进，计划会一直挂到墙钟预算用完，而「挂到超时」既不是完成也不是失败。所以升级由**证据**触发，不由心情触发。阶梯定义在 `semantics.json` 的 `suspect_policy`，判定在 `orchestrator/lease.mjs` 的纯函数 `decideSuspect`：

| 证据 | 动作 | 为什么 |
| --- | --- | --- |
| 节点答 `404 task_not_found` | **requeue** | 没有执行就没有副作用在跑。这是唯一不需要等到预算的路径，因为节点自己作证 |
| 未到预算（见下） | **wait** | 节点的 runtime 会按 `timeout_s` 杀进程，到点之前「它可能还在跑」是合法假设 |
| 到预算，且计划/任务写了 `retry_on_suspect: true` | **requeue** | 写计划的人显式选择了「宁可重跑也不卡住」。这是唯一默认之外会重放副作用的分支，必须显式声明 |
| 到预算（默认） | **reclaim** | `POST /cancel_task` 请节点停掉。取消是幂等的，而且取消成功之后状态就是**已知**的（是我们停的），比继续猜诚实 |
| 取消也要不回来 | **orphaned** | 照实记「不知道」。绝不写 `failed`——failed 声称我们知道了结果 |

预算 = `max(这次执行开始 + timeout_s + grace_ms, 失联时刻 + min_ms)`，默认 `grace_ms=60000`、`min_ms=300000`。两个约束取较晚的那个：小 `timeout_s` 不会导致秒取消，大 `timeout_s` 也不会让人干等。算不出预算（不知道何时开始、何时失联）就永远等，不猜。

- `ORCHESTRATOR_SUSPECT_POLICY=off` 退回旧行为（只标 `suspect`，永远等），用于 A/B 对比与「这条计划我就是要人盯着」。
- 节点说「它早就结束了」（`already_terminal`）时不是 orphaned：把结果取回来走正常验收（`adoptTerminal`）。
- 每一次升级都写进台账的 `suspect_policy` 流水（动作、原因、细节、失联时长），界面与日志说同一句话。
- `orphaned` 是终态，与 `failed` / `cancelled` 一样挡住下游——依赖一颗「不知道有没有跑完」的种子往下跑是没有意义的。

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
node protocol/check-boundaries.mjs # 期望 492 assertions hold / 0 violation
node orchestrator/test/verifying.mjs # 期望 8 assertions hold（验收态回归）
```

改协议的正确姿势：先改 `schemas/` 与 `semantics.json`，再同步两个实现，最后跑上面两条命令。
