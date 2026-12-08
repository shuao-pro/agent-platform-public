# Agent Platform
中文 | [English](./README.en.md)

[![node](https://img.shields.io/badge/node-%E2%89%A524-3c873a)](https://nodejs.org)
[![version](https://img.shields.io/badge/version-2.0.0-2563eb)](./package.json)
[![ci](https://github.com/shuao-pro/agent-platform-public/actions/workflows/ci.yml/badge.svg)](https://github.com/shuao-pro/agent-platform-public/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-6b7280)](./LICENSE)
[![runtime deps](https://img.shields.io/badge/runtime%20deps-0-success)](./package.json)

跨机多 Agent 编排：**Windows 做控制面，Mac 做执行节点**。任务以 DAG 计划提交，由普通代码调度（不是 LLM 决定依赖是否满足），失败按指数退避重试，产物可拉回、日志可合成时间线。

全仓库一种语言（Node.js），控制面与节点共用 `core/`，Mac 上不需要 Python。

```mermaid
flowchart LR
  subgraph W["Windows · 控制面"]
    O["orchestrator/<br/>调度 · 验收 · 观察<br/>nodes/win/ 本机 runtime"]
  end
  subgraph M["Mac · 执行节点"]
    A["nodes/mac/agent.mjs<br/>:8800 API · :8767 直连<br/>:8765 本机执行"]
  end
  O -->|HTTP + Bearer| A
  S["core/ 两端共用<br/>protocol/ 唯一事实源"] -.-> O
  S -.-> A
```

## 设计原则

1. **LLM 不决定结构。** 任务图、就绪判定、路由、重试都是普通代码；LLM 只在 `runtime` 里产出内容。
2. **控制面不碰节点进程。** 一切经节点的 HTTP 契约，节点只被动应答。
3. **协议先于实现。** `protocol/` 的 schema + 状态机 + 错误分类是唯一事实源，不许内联复刻（有机器断言守着）。
4. **一份实现，两端复用。** ACP 驱动、LLM 桥、HTTP、路径推导都在 `core/`，平台差异只在 `nodes/*/`。
5. **观察优先于猜测。** 每个任务都有台账、事件流、耗时与产物。

## 快速开始

需要两端 **Node ≥ 24**（节点用内置 `node:sqlite`，无需编译原生模块）；Mac 侧需要 DSH 提供 `dsh_next` 运行时。

```bash
./deploy/mac/install.sh          # ① Mac：首次安装（幂等，须在未沙箱的终端里跑）
node nodes/win/llm-bridge.mjs    # ② Windows：起 LLM 桥（orchestrator 也会自动拉起）
node deploy/check.mjs            # ③ Windows：端到端自检
```

之后所有日常动作走一个入口 `ap`（[docs/CLI.md](docs/CLI.md)）：

```bash
node bin/ap.mjs plans            # 有哪些计划、跑过没有、跑到哪
node bin/ap.mjs run verifying-e2e
node bin/ap.mjs watch verifying-e2e        # 或者 debug：墙钟 · 并行度 · 关键路径
node bin/ap.mjs doctor                     # 体检：node / 目录 / 计划 / 台账 / 节点 / 端口
```

`npm i -g .` 之后可以直接写 `ap plans`。它只是外壳：调度、统计、验收全部委托给下面的脚本，不另写一份。

只想看界面（一条命令：选端口 → 等它真能答 → 开浏览器）：

```bash
./start.sh                     # macOS / Linux；Windows 双击 start.cmd
node bin/ap.mjs start          # 端口被占会自动往后找，并说清谁占着
node bin/ap.mjs start --check  # 只体检，不起服务
```

带一个计划名（`node bin/ap.mjs start verifying-e2e`）会在控制台就绪后顺手起跑。

日常跑任务（`node bin/ap.mjs` 也可以直接换成 `ap`）：

```bash
node bin/ap.mjs validate                     # 计划先过校验，别用真实执行发现拼写错误
node bin/ap.mjs run demo-pipeline            # 前台跑，日志就是编排器输出
node bin/ap.mjs progress demo-pipeline --watch
node bin/ap.mjs debug parallel-mixed         # 并行度 · 关键路径 · 级联失败
node bin/ap.mjs pull demo-pipeline           # 收产物
node bin/ap.mjs selfcheck                    # 9 个计划全跑一遍并核对预期
```

改完代码从 Windows 一条命令推上去（打包→上传→解包→预检→热切换→健康检查，实测 3.4s）：

```bash
node deploy/push-mac.mjs           # --check 只预检；--no-swap 只送不切
```

> **首次安装和日常升级是两件事。** `install.sh` 会 `bootout`+`bootstrap`，用来改 plist/令牌；
> `swap.sh` 只换 `app/`、不碰 launchd 与台账，所以能从节点自己的执行通道触发——`install.sh` 不行，它会把承载命令的进程组一起杀掉。

## 三种拿到手的方式

| 形态 | 命令 | 谁该用 |
| --- | --- | --- |
| 源码 | `git clone` → `node bin/ap.mjs` | 改代码、跑 CI |
| npm | `npm i -g .` → `ap plans` | 只想用，不想记脚本路径 |
| uv / Python | `uv run protocol/cli.py check` | 用 Python 生态校验计划，零依赖（PEP 723 内联） |

JS 与 Python 是**两套独立实现**，协议层（`protocol/`）逐字节对齐由 parity 测试钉住；
计划校验这种纯契约工作两边都能做，执行与调度只有一份（`orchestrator/`）。

环境变量、直连网线、tailscale serve、排障表见 [docs/deploy.md](docs/deploy.md)。

## Web 控制台

```bash
node orchestrator/console/server.mjs                              # http://127.0.0.1:8790
node orchestrator/console/server.mjs --host 0.0.0.0 --port 8792   # 从局域网看
```

零依赖零构建：一个 `server.mjs` 加三个静态文件，事件复用 `core/sse.mjs` 往 `/api/stream` 推。
默认端口 8790 被占用时，启动会指出占用者是谁（`core/ports.mjs`）并让你换 `--port`，而不是甩一个 `EADDRINUSE`。

![控制台](docs/console-01.png)

- **看**：计划 DAG（关键路径描蓝）、任务表、台账读数、关键路径与并行度；失联标成「不知道 ≠ 失败」。
- **查**：日志 / 时间线 / 产物三个 dock，产物点开就地预览，也可以一键拉取落盘。
- **动**：运行（spawn 编排器，控制台自己不执行用户命令）、停止、刷新。

控制台是 L1 的观察入口：只读台账 + 经 gateway 和节点通信，不解析节点 SQLite。监听非回环地址时自动禁用「运行/停止」（`CONSOLE_ALLOW_RUN=0` 也能关）；设了 `CONSOLE_TOKEN` 就要求 `?token=` 或 `X-Console-Token`。

## SDK 与 MCP

给「另一个 agent」用的入口：不 shell out、不拼 URL、不自己写轮询。

```js
import { Platform } from './sdk/index.mjs';

const ap = await Platform.discover();                       // 自己找到活着的控制台
const run = await ap.run('verifying-e2e', { wait: true });   // 跑到收尾
console.log(run.detail.progress, run.detail.critical_path);  // 统计来自控制台，SDK 不重算
```

`sdk/mcp.mjs` 是同一层的 MCP 适配器（stdio），**每个工具 = 一次 SDK 调用**，任何 MCP 宿主挂上就能用：

```json
{ "mcpServers": { "agent-platform": { "command": "node", "args": ["D:/src/agent-platform/sdk/mcp.mjs"] } } }
```

三条边界（R26 / R27 机检）：不自己调度（跑计划走 `POST /api/plan/:id/run`）、不读台账、不重算关键路径与并行度；MCP 适配器的 stdout 只走 JSON-RPC 帧。完整 API、错误码与工具表见 [docs/SDK.md](docs/SDK.md)。

## 五个刻意设计的地方

| 机制 | 解决什么 | 关键取舍 |
| --- | --- | --- |
| **验收态 `verifying`** | 跑完 ≠ 跑对 | 节点只把原文挂成 `verifying`，判定权在控制面（`verifying.owner = control`），结论经 `POST /resolve_verification` 回写。非终态、不放行下游、重启不重跑 |
| **事件流 SSE** | 轮询的检测延迟 | 事件只是「该去看一眼」的提示，不是权威状态；游标是 `seq`，断线补齐；坏了只退化成轮询（10 串行任务：7.5s → 0.5s） |
| **租约与 `suspect`** | 还在跑，还是再也收不到消息 | 三分法 `ok` / `suspect(unreachable)` / `suspect(lease_stalled)`，**没有 failed**——当失败重试等于把副作用再放一遍 |
| **Git worktree 隔离** | 并发改同名文件互相覆盖 | `isolate: true` 每任务一棵树一条分支；建不出树就不跑；**不自动合并**，只给一条 merge 命令 |
| **热切换升级** | 改自己所在进程的服务 | 先 detach → 备用端口真跑新代码 → `kickstart`（不 `bootout`）→ 健康检查失败自动回滚 |

细节在 [ARCHITECTURE.md](ARCHITECTURE.md)（每条边界都有 `check-boundaries` 断言）与 [docs/protocol.md](docs/protocol.md)。

## 运行时

| runtime | 跑在哪 | 用途 |
| --- | --- | --- |
| `local_shell` | Windows | 本机命令、文件操作、断言 |
| `local_dsh` | Windows | 本机 DSH 智能体（ACP） |
| `shell` | Mac | 远端命令（zsh -lc） |
| `dsh_next` | Mac | 远端 DSH 智能体（ACP） |
| `cli:<name>` | 任一端 | 外部 CLI 助手（codex / claude / 声明表里的任意一个） |

路由是纯函数并打印理由：显式 `affinity` → 显式 `runtime` → 平台关键词计数 → 打平留 Windows（少一跳）。

### 谁来跑：`agents.json`

「任务落哪台机」和「任务交给哪个助手」是两件事。后者由声明表决定，同样是纯函数：

```json
{
  "default_agent": "coder",
  "agents": {
    "coder":    { "profile": "acp", "capabilities": ["read", "write", "shell", "git", "web"] },
    "reviewer": { "profile": "acp", "patch": "deploy/profiles/review.yml",
                  "capabilities": ["read", "shell", "git"] }
  },
  "rules": [{ "name": "review", "agent": "reviewer", "prompt": "^(?:review|audit|审查|评审)" }]
}
```

- 选择顺序：任务显式 `agent` → 第一条命中的规则 → `default_agent`；`isolate` / `require_artifacts` 的任务必须有 `write` 能力，否则计划在派发前就被拒。
- `patch` 是权限叠层。评审用 `sandbox: read-only`：能读、能跑只读命令，写操作直接拒绝——**边界在权限里，不在 prompt 里**。
- 配置错立刻失败：profile 不存在、patch 不存在、patch 里声明的 preset 没生效（`profile_not_activated`），都在发 prompt 之前失败，绝不退回默认的全权会话。
- 看当前分配：`node bin/ap.mjs agents`，加 `--plan verifying-e2e` 看某个计划里每个任务会派给谁。

### 外部 CLI 助手：`cli-agents.json`

上一节管的是 **DSH 会话**。Codex、Claude Code 这类「给一个提示词就干活」的命令行 agent 是另一套：它们自己就是执行体，没有 profile 可叠。所以走一张声明表：

```json
{
  "agents": {
    "codex": {
      "bin": ["codex"],
      "args": ["exec", "--json", "-o", "{last_message}", "-", "--skip-git-repo-check", "-s", "{sandbox}"],
      "optional": [{ "when": "model", "args": ["-m", "{model}"] }],
      "prompt": "stdin",
      "env_required": ["FREELLMAPI_API_KEY"],
      "defaults": { "sandbox": "workspace-write" },
      "output": { "kind": "jsonl", "text_file": "last_message", "session_path": "thread_id" }
    }
  }
}
```

- 计划里写 `"runtime": "cli:codex"`（或 `cli:claude`）。名字同时就是 runtime，不需要改代码再加枚举值。
- **怎么起进程是数据，怎么跑进程只有一份**：超时、取消、输出截断、Windows 的 `.cmd` shim、登录 shell 看不见 `~/.local/bin` —— 这些坑在 `core/cli-agents.mjs` 里各解一次，加一个新助手只是加一段 JSON。
- 权限边界照样在配置里：codex 的 `-s`、claude 的 `--permission-mode` 都从 `defaults` 来，**不存在**「跳过确认」这类开关（R39 断言守着）。
- 缺环境变量、二进制没装、CLI 自己报 `turn.failed` —— 一律当场失败并说清缺什么；`ap doctor` 会单独打一行 `适配器`。
- 落点：默认在本机跑（二进制在控制面上）；计划显式 `affinity: "mac"` 才下发节点。

## 计划长什么样

```json
{
  "plan_id": "demo-pipeline",
  "max_concurrency": 4,
  "tasks": [
    { "task_id": "mac-write", "runtime": "dsh_next", "prompt": "…", "expect": "OK", "timeout_s": 300 },
    { "task_id": "win-verify", "runtime": "local_shell", "prompt": "type build\\x.txt",
      "expect": "OK", "depends_on": ["mac-write"] }
  ]
}
```

字段由 `protocol/schemas/plan.schema.json` 封闭校验，写错字段名直接 `exit 2`。`orchestrator/plans/` 有 13 个可直接运行的示例（含负样本）。

## 验证基线

```bash
node protocol/check-boundaries.mjs   # 492 assertions
node protocol/test/parity.mjs        # 32/32 JS ≡ Python
node orchestrator/selfcheck.mjs      # 9/9 plans match expectation
node deploy/check.mjs                # 8/8 PASS（真跑一个跨机任务）
```

共三十一项回归（`protocol/test` · `core/test` · `nodes/mac/test` · `orchestrator/test` · `sdk/test` · …），改动协议/控制面/节点后必须全绿。CI 跑其中三十项；`selfcheck` 与 `deploy/check.mjs` 手动跑，后者要真实 Mac 节点。

## 语言

命令行和控制台都是双语的：`ap --lang en …` 或 `AP_LANG=en`（默认中文）。文案在 `core/i18n.mjs` 一处 `t(中文, English)` 双写，服务器返回的数据与计划里的正则不翻。
文档有英文版：[`README.en.md`](./README.en.md)、[`ARCHITECTURE.en.md`](./ARCHITECTURE.en.md)、[`docs/CLI.en.md`](./docs/CLI.en.md)、[`docs/SDK.en.md`](./docs/SDK.en.md)。

## 传输与节点清单

节点在哪、令牌从哪来、要不要加密 —— 三件事各只有一个落点，改一处就够。

| | 唯一来源 | 说明 |
|---|---|---|
| 地址 · 令牌 · 放行 | `nodes.json`（默认 `$DSH_AGENT_HOME/nodes.json`） | 优先级：环境变量 `GW_URL`/`GW_TOKEN` > 清单条目 > 本机默认 `127.0.0.1:8800`。文件里只写 `token_env` 指到哪一枚令牌，别把令牌提交进仓库 |
| 证书与 TLS 参数 | `core/tls.mjs` | 两个对外口（8800 API / 8767 直连）共用一份；`DSH_TLS_REQUIRE=1` 却没有证书时直接失败，不静默退成明文。8765 只绑 127.0.0.1，本机环回不加密（tailscale serve 在前终结 TLS） |
| 证书从哪来 | `deploy/certs.mjs` | openssl 生成本地 CA + 叶子证书（SAN 自动收本机域名与地址），末尾打印两端要填的片段 |
| 部署走哪条通道 | `deploy/ssh.mjs` + `nodes.json` 的 `ssh` 块 | 默认优先 ssh（节点进程崩了也能送代码上去），连不上才退回 8767 的 `/exec`，并打印为什么退。`--ssh` / `--http` 可强制 |

```bash
node deploy/certs.mjs          # 生成到 $DSH_AGENT_HOME/certs
node deploy/certs.mjs --check  # 读回 subject / SAN / 有效期 / sha256
ap nodes                       # 现在实际连的是哪台、令牌来自哪、信哪张 CA、ssh 连哪
ap deploy push                 # 优先 ssh，连不上退回执行口（日志第一行写明哪条赢了）
ap deploy push --check         # 只让节点预检新代码，不切换
node deploy/check.mjs          # 传输加密时这一行会写 TLS
```

放行名单默认只含 `127.0.0.1` 与 `::1`：跨机第一次连会拿到 403 `peer_not_allowed`，这是设计如此 —— 把对方地址写进 `allow`（或设 `DSH_GATEWAY_ALLOW`）即可。走 tailnet 就把 tailnet 地址写进去，CN 用域名、不要用 IP，证书 SAN 要对得上。

## 安全与贡献

- 执行口本身就能跑 shell：它的边界是 **IP 允许名单 + Bearer token**，不是沙箱。
  放行非回环地址却没设 token 时，节点启动会打印明确警告。详见 [SECURITY.md](./SECURITY.md)。
- token 比较走恒定时间；所有响应默认带 `nosniff` / `no-referrer`，控制台 HTML 带 CSP。
- 想一起改：先看 [CONTRIBUTING.md](./CONTRIBUTING.md) 的五条硬约束与提交前检查清单。

## License

MIT，见 [LICENSE](LICENSE)。
