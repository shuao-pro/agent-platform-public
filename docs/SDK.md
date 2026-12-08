# SDK 与 MCP：让另一个 agent 直接调用

平台已经有三个入口：写计划的 JSON（L0）、命令行 `ap`、Web 控制台。它们都是给人用的。
**agent 需要的是第四种：一个函数调用**，不必拼 URL、不必解析控制台回答、不必自己写轮询。

```js
import { Platform } from './sdk/index.mjs';

const ap = await Platform.discover();          // 自己找到正在跑的控制台
const run = await ap.run('verifying-e2e', { wait: true });
console.log(run.detail.progress, run.detail.critical_path);
```

## 为什么不是「再写一层调度」

因为调度已经有一个主人了。SDK 只做两件事：**把控制台的 `/api/*` 与节点的 `/tasks` 包成函数**，
以及**把 plan 文件写进 L0**。除此之外它一条判断都不加，理由是三条（由 R26 / R27 机检）：

| 不做 | 为什么 | 谁在做 |
|------|--------|--------|
| 不 spawn 编排器、不 import `orchestrator` | 一旦 SDK 自己调度，就会多出第三个台账写入者，「这次运行是谁写的」再也说不清 | `POST /api/plan/:id/run` → 控制台 spawn 编排器 |
| 不读 `runtime/state` 台账 | 状态必须只有一个来源；SDK 直接读盘等于绕过控制台的缓存与合并逻辑 | 控制台 |
| 不重算关键路径 / 并行度 | 两处各算一遍必然漂移，最后没人知道哪个数是对的 | `observe.mjs`（控制台调用它） |

一句话：**SDK 是遥控器，不是第二台发动机。**

## 快速开始

```bash
# 1. 先把控制台拉起来（一键启动，端口被占会自动顺延）
ap start --no-open

# 2. 用 SDK
node --input-type=module -e '
import { Platform } from "./sdk/index.mjs";
const ap = await Platform.discover();
for (const p of await ap.plans()) console.log(p.id, p.counts, p.running ? "运行中" : "");
'
```

在仓库内直接用相对路径 import 即可；作为依赖安装时 `package.json` 已经暴露了
`exports`：`import { Platform } from 'agent-platform'`。

## 找控制台：`Platform.discover()`

端口不是常量。本机 8790 长期被反代占着，`ap start` 会顺延到 8791/8792 —— 写死端口的调用方
只能靠人告诉它。`discover()` 从 8790 往后探 20 个端口，**只认 `/api/meta` 里
`name === "agent-platform console"` 的那个**，所以不会把别人的服务当成平台。

```js
const ap = await Platform.discover();                 // 127.0.0.1:8790..8809
const ap2 = await Platform.discover({ from: 9000 }); // 换一段
const ap3 = new Platform({ url: 'http://127.0.0.1:8792', token: '...' });
```

环境变量与 CLI / 控制台同名：`CONSOLE_URL`、`CONSOLE_PORT`、`CONSOLE_TOKEN`、`GW_URL`、`GW_TOKEN`。
设了 `CONSOLE_URL` 就不做探测。

## 计划：看与跑

| 调用 | 对应 | 说明 |
|------|------|------|
| `meta()` | `GET /api/meta` | 服务标识、协议版本、目录、`allow_run`、节点地址 |
| `plans()` | `GET /api/plans` | 每个计划的 id / 任务数 / 状态计数 / 是否在跑 / 进度 |
| `plan(id)` | `GET /api/plan/:id` | **权威状态**：任务行、counts、progress、墙钟、关键路径、失败原因 |
| `run(id, {wait})` | `POST /api/plan/:id/run` | 起一次运行；`wait: true` 时轮询到收尾再返回 |
| `wait(id)` | 轮询 `GET /api/plan/:id` | 只等，不启动 |
| `stop(id)` | `POST /api/plan/:id/stop` | 停掉控制台起的那个编排器进程；计划已收尾但进程还在收尾退出时它会成功，从没启动过的则是 `not_running` |
| `logs(id, {since})` | `GET /api/plan/:id/log` | 编排器输出行 + `last_seq` 游标（拿它做增量 tail） |
| `timeline(id)` | `GET /api/plan/:id/timeline` | 台账 + 节点事件合并，`{ events, window, node_errors }` |

两条语义必须记住：

1. **`run` 是恢复不是重来。** 台账里已终态的任务不会重新执行 —— 断线恢复靠它。
   要重来请删台账或换 `--state` 目录（`ap run --reset` 是存档不是删）。
2. **`wait` 超时抛 `SdkError('timeout')`，并把最后一次详情挂在 `err.body` 上。**
   调用方据此决定是继续等、停下、还是看 `err.body.diagnosis` 里的失败原因。

```js
const r = await ap.run('e2e-app', { wait: true, timeoutMs: 5 * 60_000 });
if (r.detail.progress.bad) {
  console.log(r.detail.diagnosis.failures);  // [{id, error}]
}
```

## 产物

控制台把产物按 `<plan>/<task_id>/<相对路径>` 落盘。`artifacts(id)` 列已拉取的，
`pullArtifacts(id)` 从节点拉取，`artifact(id, 路径)` 读一个：

```js
const files = await ap.artifacts('e2e-app');       // [{ task_id, rel, ... }]
const one = await ap.artifact('e2e-app', files[0]); // 直接传上面的对象也行
if (one.text !== undefined) console.log(one.text);
else console.log('binary', one.bytes, 'bytes');
```

文本按 Content-Type 判定，**不按扩展名猜**；二进制返回 `{ buffer }` 而不是塞进字符串。
默认上限 8MB（`{ maxBytes }` 可调），超了抛 `code: 'too_large'` —— agent 的上下文不该被一个镜像撑爆。

## 事件流：提示，不是状态

```js
const sub = ap.subscribe((ev) => {
  // ev = { id, event, data }；比如 ev.event === 'run.end'
  if (ev.event === 'run.end') refreshed = ap.plan(ev.data.plan_id);
});
// ...
sub.close();
```

事件是「什么时候去看」的提示，权威状态永远靠 `plan(id)` 拉（见 ARCHITECTURE 1.45）。
所以 SDK 不提供「按事件拼出最终状态」这类方法 —— 那等于把提示当来源。

## 节点：不经过计划跑一次

```js
await ap.health();                                     // 节点在不在、几个 worker
const t = await ap.submitTask({ prompt: 'sw_vers', runtime: 'shell', timeout_s: 60 });
const done = await ap.waitTask(t.task_id);              // { status, task, result }
console.log(done.status, done.result.text);
```

适合一次性探针；有依赖关系的活请写计划 —— 依赖、重试、验收都在计划里，节点不懂这些。

## 写计划：只写 L0 的输入

```js
const doc = {
  plan_id: 'nightly',
  max_concurrency: 2,
  tasks: [
    { task_id: 'build', runtime: 'local_shell', prompt: 'npm run build' },
    { task_id: 'test', depends_on: ['build'], runtime: 'local_shell', prompt: 'npm test' },
  ],
};

await ap.validate(doc);                     // { ok, errors, warnings } —— 用协议层那一份 schema
await ap.writePlan(doc, { overwrite: true }); // 写进 plans/，返回 { id, file }
await ap.run('nightly', { wait: true });
```

`validate` 走的是 `protocol/` 那一份 schema（不是拷贝），所以**环与悬空依赖在这里就会被打回**，
不会等到编排器跑到一半死锁。`writePlan` 只落文件、不触发运行：把「写」和「跑」分开，
才不会出现「提交了但没跑」和「跑了但不是这份」两种都难查的情况。

## MCP：连配置都不用写代码

`sdk/mcp.mjs` 是 stdio MCP 服务器，**每个工具 = 一次 SDK 调用**，里面没有第二个业务判断。

任何 MCP 宿主都能挂它，配置就一段：

```json
{
  "mcpServers": {
    "agent-platform": {
      "command": "node",
      "args": ["D:/src/agent-platform/sdk/mcp.mjs"],
      "env": { "CONSOLE_URL": "http://127.0.0.1:8792" }
    }
  }
}
```

`CONSOLE_URL` 可以不给 —— 不给就自己 `discover()`。

| 工具 | 做什么 |
|------|--------|
| `plans_list` | 列出所有计划（含进度、是否在跑） |
| `plan_get` | 一个计划的权威详情 |
| `plan_run` | 起运行；`wait: true` 等到收尾 |
| `plan_stop` | 停掉控制台起的编排器 |
| `plan_logs` | 编排器输出行（带 `since` 游标） |
| `plan_timeline` | 合并时间线 |
| `plan_artifacts` | 已拉取的产物列表 |
| `plan_artifact` | 读一个产物（文本给文本，二进制给大小） |
| `node_health` | 节点健康 |
| `node_submit` | 直接给节点抛一个任务 |
| `node_task` | 查任务；`wait: true` 等到终态并带结果 |
| `node_cancel` | 取消任务 |

两条实现约束（R27 机检）：

1. **stdout 只走 JSON-RPC 帧**，日志一律 stderr —— 一行 `console.log` 就足以让宿主解析失败、断开整条连接。
2. **工具失败 ≠ 协议错误**：业务失败回 `isError: true` 和一句人读的原因，让模型自己改参数重试。

## 错误模型

所有失败都抛 `SdkError`，带 `status` / `code` / `body`：

| `code` | 什么时候 | 怎么办 |
|---------|----------|--------|
| `unreachable` | 控制台没起 / 端口不对 | `ap start`，或改用 `Platform.discover()` |
| `unauthorized` | 设了 `CONSOLE_TOKEN` 但没带对 | 传 `{ token }` 或设 `CONSOLE_TOKEN` |
| `unknown_plan` | 计划文件不存在 | `plans()` 看可用 id |
| `run_disabled` | 控制台只读（监听了非回环地址或 `CONSOLE_ALLOW_RUN=0`） | 在回环地址上起控制台 |
| `already_running` | 同名计划已经在跑 | 先 `plan(id)` 看进度，或 `stop` |
| `not_running` | `stop` 一个没在跑的计划 | 无操作（这是事实，不是故障） |
| `timeout` | `wait` 等超了 | 看 `err.body.progress` 决定继续等还是停 |
| `aborted` | 传进去的 `AbortSignal` 被取消 | — |
| `invalid_plan` / `exists` | `writePlan` 校验不过 / 文件已存在 | 看 `err.body`；要覆盖传 `overwrite: true` |
| `too_large` | 产物超过 `maxBytes` | 调大上限，或用 `ap pull` 落地再看 |

**错误信息是英文。** 库的异常是 API 的一部分，不是界面文案：同一条代码路径在 `--lang en` 与中文下
必须返回同样的字符串，否则调用方的分支判断会随语言变化。界面文案照旧走 `core/i18n.mjs`。

## 谁拥有什么

| 入口 | 面向 | 拥有什么 | 不拥有什么 |
|------|------|----------|------------|
| `plans/*.json`（L0） | 人 / agent | 决定做什么、任务的依赖与验收 | 调度、状态 |
| `ap` | 终端 | 动作表、计划名解析、退出码 | 业务逻辑（全部委托） |
| Web 控制台 | 浏览器 | 观察界面、Run/Stop 按钮 | 挑端口、开浏览器 |
| `sdk/` | 另一个 agent | 客户端封装、MCP 投影 | 调度、统计、台账 |
| `orchestrator/` | — | 判就绪、发任务、验收、重试、写台账 | 执行用户命令、跑 runtime |

## 排障

- **`unreachable` 但控制台明明开着**：多半是端口漂了（8790 被占 → 8792）。用 `Platform.discover()`。
  确认端口：`ap doctor` 的「控制台端口」一行会连占用者一起打出来。
- **`401`**：控制台设了 `CONSOLE_TOKEN`。SDK 与 `ap` 读同一个变量名，别只给一边。
- **`run` 立刻返回但什么都没跑**：计划已经全终态了 —— 这是恢复语义，不是 bug。
- **`plan_artifact` 404**：产物还没从节点拉过来，先 `pullArtifacts(id)`（界面上是「拉取产物」）。
- **MCP 宿主连不上 / 一片空白**：先手动跑一次 `node sdk/mcp.mjs`，它不会打印任何东西是正常的
  （stdio 服务器在等输入）；把 `CONSOLE_URL` 指对，或用 `echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node sdk/mcp.mjs` 验证。

## 测试

```bash
node sdk/test/sdk.mjs   # 13 断言：真起一个控制台、真跑一次 shell 计划
node sdk/test/mcp.mjs   # 10 断言：stdio 握手、工具表、失败即 isError、stdout 只有帧
```

两条都绑临时端口、临时目录，不碰本机台账；`sdk.mjs` 里那条 `run({wait})` 是唯一会 spawn 子进程的用例，
也是唯一能证明「等」不是空转的用例。
