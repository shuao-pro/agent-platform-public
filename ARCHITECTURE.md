# 架构与职责边界（v2.0.0）
中文 | [English](./ARCHITECTURE.en.md)

本文件是**可执行的架构约定**，不是说明性散文：每一条都能用 `node protocol/check-boundaries.mjs` 断言。
改代码前先读它，改完跑一次断言——违反边界会打印 `FAIL R<n>` 并以非零码退出。

## 1. 六层，一句话职责

| 层 | 位置 | 一句话 | 不允许越界的典型表现 |
|----|------|--------|--------------------|
| L0 决策层 | `orchestrator/plans/*.json`（由 DSH 会话/人写） | 决定**做什么**：拆任务图、写 prompt、声明验收条件 | 用 LLM 判断「依赖满足了吗」；直接改台账；直接 POST 网关；决定任务落哪台机 |
| L1 控制面 | `orchestrator/orchestrator.mjs`、`observe.mjs`、`lease.mjs`、`events.mjs`、`cli.mjs`、`validate-plans.mjs`、`console/`、`bin/ap.mjs` | 判就绪、选节点、发任务、收结果、**在 `verifying` 上判验收谓词**、**判失联（suspect）**、退避重试、落台账 | 直接 spawn runtime 进程；解析节点的 SQLite；自己跑用户命令（`local_shell` 除外）；自己判「依赖是否满足」（交给 `core/plan.mjs`） |
| L2 协议层 | `protocol/`（schemas + semantics + semantic.mjs/semantic.py） | 两端的**共同语言**：字段、状态机、错误分类 | 做 IO；做路由；推进状态；知道任何一台机器的存在 |
| L3 执行节点 | Mac `nodes/mac/agent.mjs`（+ `store.mjs` / `artifacts.mjs`） | 收任务、排队、跑 runtime、发事件、登记产物、崩溃可恢复；**执行时铸造/续租租约**；有谓词时把完成的活挂成 `verifying` 等控制面判定 | 决定任务该不该给自己；读 plan 文件；**自己判验收谓词**；改别的节点台账；主动推控制面（当前是拉模型） |
| L4 适配层 | `core/acp.mjs`（两端共用）+ `nodes/win/local-dsh.mjs`、`nodes/mac/runtime-acp.mjs`、`runtime-shell.mjs` | 把「跑一次 agent」封成统一调用：spawn→握手→prompt→收流→取消→销毁 | 决定任务成功还是失败（验收是 L1）；理解 prompt 内容 |
| L5 Worker | `dsh --profile acp` 子进程、`/bin/zsh` | 真正干活 | 改台账；自己发协议事件（由 L4 代发） |

```
L0 写 plan ──▶ L1 判就绪/路由 ──HTTP──▶ L3 节点 ──▶ L4 适配 ──▶ L5 worker
                    │                      │
                    └──── L2 协议层（两端都 import，不属于任何一方）────┘
```

## 1.4 验收态（`verifying`）归谁

状态机里 `running → verifying → completed|failed` 是刻意拆开的两步，因为**执行成功**和**结果正确**是两件事。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| L3 节点 | 跑完 runtime 后，若任务声明了 `expect`/`expect_regex`，把状态如实挂成 `verifying` 并带上原文；保留结果与产物 | 不评估谓词、不判分、不自行翻案 |
| L1 控制面 | 拉取 `verifying` 任务，跑谓词判定，把结论经 `POST /resolve_verification` 回写 | 不自己重跑任务、不绕过台账 |
| L2 协议层 | 定义 `verifying.owner = control`、`terminal = false`、允许的后继态 | 不参与判定、不知道机器存在 |

三条硬约束（`orchestrator/test/verifying.mjs` 守着）：

1. `verifying` 不是终态，下游任务不放行。
2. 节点重启时 `verifying` 行不重跑（重跑会重复副作用），等控制面补判定。
3. 谓词不满足按 `semantic` 记账、默认不重试；是否重试只看计划的 `retry_on_validation`。

## 1.45 事件流（推送）归谁

`GET /events` 是**单向提示通道**，不是状态源。这条边界一旦松掉，控制面就会开始相信推送里的字段，而推送是按「事件发生那一刻」写的，不保证是最新状态。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| L3 节点 | 写库成功后广播事件；提供 `?since=` 回放与实时订阅 | 不判断「该不该完成」；不在事件里塞结论 |
| L1 控制面 | 订阅事件决定「什么时候去看」，然后照常拉 `get_task` | 不把事件负载当权威状态；不自己拼 SSE 帧 |
| L4 适配层 | `core/sse.mjs` 定义唯一的帧格式与两种连接端 | 不掺业务语义 |

两条硬约束（R10 / R11）：

1. `text/event-stream` 只在 `core/sse.mjs` 出现——两端各写一份帧格式必然漂移。
2. 节点不得在事件里带 verdict 类结论——判定权在控制面（见 1.4）。

## 1.47 租约与失联判定归谁

回答的是「这个任务还在跑，还是我再也不会收到它的消息了」。判词只有一个来源，否则会出现「控制面觉得失联、节点觉得正常」的僵局。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| L3 节点 | 执行时铸造 `lease_token`，按 `HEARTBEAT_MS` 续租，收尾归还；在 `/get_task` 回报 `heartbeat_at` | 不判定自己失联，不把租约过期当成失败 |
| L1 控制面 | 用 `assessContact()` 得出 `ok` / `suspect`，写台账并让人看见 | **不自己铸造或续期租约**（R12）；不把 `suspect` 当失败去重试 |
| L2 协议 | `semantics.json` 的 `lease` 段给出 TTL / 心跳 / 判失联阈值；`suspect` 是非终态 | 不规定判定算法 |

判定分三分法：`ok` / `suspect(unreachable)` / `suspect(lease_stalled)`，**没有 `failed`**。理由在代码里也写了：活可能还在节点上跑，当失败去重试等于把同一份副作用再放一遍。

两条硬约束（R12 / R13）：

1. 租约只由节点铸造——控制面负责「判断」，节点负责「证明自己还活着」，职责不能混。
2. `suspect` 不进任何终态集合——否则「不知道」被当成「已结束」，台账从此不可信。

### 失联之后的升级阶梯

以前 `suspect` 之后怎么办是空白：脚本会一直等，等到计划墙钟用完，人来看 `observe` 才知道。这条现在有默认答案，但它不是「超时就判失败」——那等于重放副作用。

| 证据 | 动作 | 谁有权决定 |
| --- | --- | --- |
| 节点答 `404 task_not_found` | 立刻重排 | 节点作证，控制面执行 |
| 没到预算 | 等 | 纯函数 `decideSuspect`，无副作用 |
| 到预算 + `retry_on_suspect:true` | 重排（会重放副作用） | **写计划的人**显式声明 |
| 到预算（默认） | 请节点取消 → `cancelled` | 控制面；取消幂等，状态回到「已知」 |
| 取消也要不回来 | `orphaned` | 控制面照实记「不知道」，绝不写 `failed` |

预算 = `max(开始 + timeout_s + grace_ms, 失联 + min_ms)`。判定与执行是分开的：`orchestrator/lease.mjs` 里的 `decideSuspect` 是纯函数（给定证据只出结论，`test/lease.mjs` 27 条断言钉住它），真正发请求、写台账、算退避都在 `orchestrator.mjs`。这样「什么时候动手」可以单测，「动手之后世界变成什么样」用 `test/suspect-policy-e2e.mjs` 的四个假节点场景端到端钉住。

`orphaned` 是新增的终态：它和 `failed` / `cancelled` 一样挡下游，但语义不同——failed 声称我们知道了结果，orphaned 只说不知道。计划结算因此从「有没有 failed」改成「是不是全部 completed」：以前计划超时、任务全被取消也会打 SUCCEEDED，那是把「没跑完」当成了通过。

## 1.48 工作树隔离归谁

回答的是「两个并发任务改同一个文件时，谁的改动去哪了」。隔离只解决「互不覆盖」，不解决「合并」——那是人的决定。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| L4 `core/worktree.mjs` | 唯一入口：`createWorktree` / `removeWorktree` / `listOwn`，解析 repo 与子目录前缀 | 不做合并、不做冲突检测、不 prune 别人的树 |
| L3 节点 | 任务带 `isolate` 时在自家 `runtime/worktrees` 下建树，把 cwd 指过去，产物按树的根扫 | 不自己拼 `git worktree` 命令（R15）；不因为建树失败就静默回落共享目录 |
| L1 控制面 | 远端把 `isolate` 透传给节点，本地自己建树并记账；`observe`/`cli` 展示分支 | 不跨任务合并，不替人决定保留谁的改动 |

两条硬约束：

1. **建不出树就不跑**（R16：`worktree_unavailable` 必须在代码里出现）。静默回落到共享工作区，等于把「已隔离」这个承诺偷偷换成「没隔离」——比一开始就不隔离更坏，因为调用方已经按隔离去设计了。
2. **合并只能由人或 agent 决定**。工具输出的是 `git -C <repo> merge --no-ff dsh/<task>` 这条命令，不是执行结果。机器硬合要么冲突、要么静默丢改动，而后者在无人值守编排里不会被任何人发现。

顺带解释了「为什么没有 Integration Agent」：先把「谁改了哪棵树」变清楚，合并才是一个可以讨论的问题；在这之前谈自动集成只是把冲突往后推。

## 1.49 部署与升级归谁

回答的是「改完代码怎么安全地让节点跑上新代码」。这里有一条排他约束：**改自己所在进程的服务，不能用会杀掉自己的方式**。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| L3 节点 `POST /upload` | 接收部署包并落盘（`nodes/mac/upload.mjs` 是唯一写盘入口） | 不决定装到哪（路径由请求给，但必须命中 `UPLOAD_ROOTS` 白名单）；不做解包/替换/重启 |
| 部署脚本 `deploy/mac/swap.sh` | 预检（语法 + 协议 + 备用端口真跑）→ 原子换 `app/` → `kickstart` → 健康检查 → 失败回滚 | 不改 plist、不动 `state/`（台账）、不 `bootout`（那会杀掉承载命令的进程组） |
| `deploy/mac/install.sh` | **只在**首次安装、改 plist、换令牌时用；会 `bootout`+`bootstrap` | 不用于日常升级（从节点自己的执行口触发就是自杀） |
| 控制面 `deploy/push-mac.mjs` | 打包 → `POST /upload` → 远端解包 → 调 `swap.sh` → 读日志与 `/health` | 不解析节点 SQLite、不替节点判定「装好了」——结论只认 `SWAP_OK` + 健康检查 |

两条硬约束：

1. **落盘只在一处**（R17：`agent.mjs` 内不得出现 `createWriteStream`）。半截文件、大小上限、`.part` 改名这三件事只要各自实现就会各自漏。
2. **白名单不是前缀比较**（R18：`upload.mjs` 必须出现 `path.sep`）。`~/AgentPlatform2` 会被字符串前缀版的 `~/AgentPlatform` 放行——这是最容易被写成「看起来对」的一行。

顺带解释了「为什么升级不用 `install.sh`」：它的正确性依赖「运行它的 shell 不会被自己要重启的服务带走」。从 8767/8765/tailscale 8443 触发时这个前提不成立（踩过三次），所以日常路径换成 detach + `kickstart` + 自动回滚。
## 1.55 Web 控制台归谁

`orchestrator/console/` 是 L1 的**人眼入口**，不是新的一层。它把本来就属于 L1 的三件事暴露成 HTTP：读台账、经 `GatewayClient` 问节点、spawn 编排器。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| 控制台 | 读 `runtime/state/*.json` 与 plan 文件、转发 gateway 查询、用 `core/sse.mjs` 的 `sseStream` 往浏览器推事件、`spawn` 编排器 | 不解析节点 SQLite；不自己拼 SSE 帧；不 `exec` 用户命令；不实现第二套判分/失联逻辑（复用 `core/plan.mjs`、`artifact-pull.mjs`） |
| 前端（`static/`） | 渲染、交互、`EventSource` 订阅 | 不引 CDN、不构建、不持有任何凭据 |

两条边界规则守着它：**R10**（`text/event-stream` 字面量只能出现在 `core/sse.mjs`，控制台目录里一律不得出现）和 **R20**（控制台不得自己 exec 命令）。另有 R21 让产物落盘只有 `artifact-pull.mjs` 一处、R22 禁止前端引入 CDN 依赖。

控制台跑起来之后 `orchestrator/observe.mjs` 仍然有用：它给的是可 grep、可进 CI 的一行行输出，控制台给人看。两者共用同一份统计实现，避免对同一次运行给出两个「并行度」。

## 1.58 统一入口 `ap` 归谁

`bin/ap.mjs` 是 L1 的**命令行门面**：它把动作名翻成既有脚本，再把退出码原样带回来。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| `ap` | 解析计划名（裸名字 → `orchestrator/plans/*.json`）、转 SIGINT、透传退出码、体检（`doctor`）、列计划（`plans`） | 不实现调度、不实现统计、不实现验收、不落盘、不拼 SSE、不 spawn acp |
| 被委托的脚本 | 真正干活，并拥有自己的测试 | 不知道 `ap` 存在 |

三条约束：

1. **委托而已。** 出现第二个「并行度」算法就是失败——`runStats` / `criticalPath` 只有 `core/plan.mjs` 一份。
2. **退出码原样透传。** 脚本里 `ap validate && ap deploy push --check` 依赖它，吞掉退出码就等于关掉了这道闸。
3. **边界规则照样管它。** R3（不得 spawn acp）与 R10（不得拼 SSE）的 path 都扩到了 `bin/ap.mjs`；R1/R2/R5 之类按层分文件，它不在其中。

`ap node` 是个例外中的例外：它直连节点、绕过计划图，只用于排障。正常调度不走这条路，否则「谁决定任务落哪台机」就又散了。

## 1.60 「谁去跑」归谁

任务由**哪个助手**执行，是 L1 的决定，且必须是纯函数决定。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| `core/agents.mjs`（L1） | 读 `agents.json` 声明表、按「显式 → 规则 → 默认」选，校验能力是否够（`isolate`/`require_artifacts` 需要 write） | 不判断任务该不该跑、不决定重试 |
| 控制面（`orchestrator.mjs`） | 一次性预解析，把 `agent / agent_profile / agent_patch` 钉在任务上并随提交下发；台账记这三个字段 | 不自己编默认助手或规则表；不传绝对路径给别的机器 |
| 节点（`nodes/mac/`） | 只透传：`dsh --profile <p> --patch <相对路径>`；profile/patch 不存在在**入队前**就 422 | 不重新判定该用谁（它没有计划，判两遍必然分叉） |

三条硬约定：

1. **判定要可重放。** 和关键词路由一样，用声明表 + 正则，不用 LLM——否则同一个计划两次派发会落在不同助手上。
2. **配置错必须立刻失败。** profile 不存在、patch 不存在、patch 里的权限叠层没生效，都必须是失败任务，不能退回默认会话。dsh 对写错的 patch 只打一行 `warning: 1 entry did not activate` 就继续启动，权限是默认那个——所以节点在 `session/new` 之后、发 prompt 之前验一遍 `--patch` 是否真的激活了（`profile_not_activated`）。
3. **跨机器只传相对路径。** 声明表里写 `deploy/profiles/review.yml`，控制面用绝对路径跑本机任务，发给节点的是相对路径，由节点按自己的仓库根解析。

`review.yml` 是这套机制的实例：它显式声明一个 `sandbox: read-only` 的 preset 并把 `defaultPreset` 指过去。不声明 preset 就写 `defaultPreset: read-only` 的话，dsh 只有 `workspace-write` / `danger-full-access` 两个内置名字——启动只 warning，评审 agent 会照常把文件写出来（实测过）。

## 1.62 界面语言归谁

**运行时输出**（命令行与控制台）的语言由 `core/i18n.mjs` 一处决定；**文档**是两份独立文件，不是同一个开关。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| `core/i18n.mjs`（L1 底座） | `t(中文, English)` 双写在调用点、语言优先级（`--lang` > `AP_LANG` > `LC_ALL/LC_MESSAGES/LANG` > `zh`）、`stripLangArgs` 摘开关 | 不做 keyed catalog、不读配置文件、不认识任何业务词 |
| `bin/ap.mjs` · `deploy/check.mjs` · `orchestrator/console/static/app.js` | 全部用户可见文案经 `t()`；ap 把语言写回 `AP_LANG`，委托出去的子进程自然同语言 | 不各自解析 `--lang`、不翻译服务器返回的数据（计划名、任务 id、编排器错误原文） |
| 文档 | `README.md` / `ARCHITECTURE.md` / `docs/*.md` 与 `*.en.md` 成对，首行互链 | 不自动生成（翻译要保结构，机器翻会毁表格与代码块） |

三条硬约定：

1. **不做 keyed catalog。** `t('未跑', 'not run')` 双写在同一行：漏一边是语法错误，编译期就挡住；keyed 表漏一条则会静默回退中文或把 key 打给用户。
2. **数据不翻。** agents.json 的规则正则 `^(?:review|audit|审查|评审)` 是**数据**——它要匹配中文提示词。英文模式下只把非 ASCII 显示成 `\uXXXX`（`promptText()`），源码不变。
3. **不变量要有机检。** `core/test/i18n.mjs` 用一个字符扫描器抹掉注释、记住字符串区间、再抹掉 `t(...)` 整段，剩下的源码里不许出现汉字。这条断言在测试里而不在 `boundaries.json` 里：后者是逐文件正则，认不出「这行汉字在不在 `t()` 里」。

## 1.64 一键启动归谁

一条命令把控制台拉起来：`bin/start.mjs`（Windows 双击 `start.cmd`，macOS / Linux `./start.sh`，或 `ap start`）。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| `bin/start.mjs`（L1 门面） | 选端口（被占就往后找并打印占用者）→ 起控制台 → **用 `/api/meta` 确认它真能答** → 打印六行 → 可选开浏览器 → 收尾 | 不 spawn 编排器（跑计划一律 `POST /api/plan/:id/run`）、不碰 ACP、不拼 SSE、不读台账 |
| `orchestrator/console/server.mjs` | 真正监听、提供 `/api/*` 与静态页 | 不为自己挑端口、不开浏览器、不管进程怎么退出 |
| `core/ports.mjs` | 端口占用者查询，一处实现 | 不决定「换哪个端口」 |

三条硬约定：

1. **「起完了」= 接口能答，不是监听成功。** `app.listen` 回调早于路由就绪、更早于台账扫描；启动器一律拿 `/api/meta` 探到真答案才算成，否则退出 1 并带着日志路径。
2. **端口被占不是错误。** 往后找 `PORT_SPAN`(20) 个，找到就 `warn` 说明占用者；整段都被占才退出 1 —— 本机 8790 长期被反代占用，把「被占」当失败等于这个命令永远用不了。
3. **启动器不许长出第二套调度。** 跑计划走控制台的 HTTP 接口（R25 机检）：一旦启动器自己 `spawn orchestrator.mjs`，就会出现「界面里的运行」和「命令行的运行」两套台账写入者。
4. **凡是问外部服务的探活都必须有界，而且必须真的把请求掐掉。** 只 `Promise.race` 一个「3 秒后失败」的定时器是不够的——底层 socket 会活到全局超时（`GW_TIMEOUT_MS` 默认 60 秒），命令看起来已经干完，进程却还吊着。启动器与控制台的探活各有一个更短的上限（`CONSOLE_GW_HEALTH_MS`，默认 2000），测试里则钉「几秒内必须退出」。

## 1.66 SDK 与 MCP 归谁

回答的是「agent 想用这个平台，从哪儿进」。答案是**只读的遥控器**：`sdk/index.mjs` 把控制台的
`/api/*` 和节点的 `/tasks` 包成函数，`sdk/mcp.mjs` 再把它们投影成 MCP 工具。

| 谁 | 做什么 | 不做什么 |
|----|--------|----------|
| `sdk/index.mjs`（L1 门面） | 包 HTTP（URL / 令牌 / 超时 / 错误形状）、轮询等收尾、读产物、按协议层 schema 校验并写 plan 文件 | 不 spawn 编排器、不读台账、不重算关键路径与并行度、不碰 ACP |
| `sdk/mcp.mjs`（投影） | stdio JSON-RPC：`tools/list` 与 `tools/call`，**每个工具 = 一次 SDK 调用** | 不实现第二个业务判断；不往 stdout 写任何非帧内容 |
| `core/http.mjs` | `fetchBytes` 是唯一的请求出口，`fetchJson` 建在它上 | 不做重试策略、不理解业务状态 |

三条硬约定：

1. **遥控器不是第二台发动机（R26）。** 跑计划永远走 `POST /api/plan/:id/run`。SDK 一旦自己
   spawn 编排器，就会出现第三个台账写入者，而「这次运行是谁写的」恰恰是这个平台最不想猜的事。
2. **统计只有一处。** 关键路径、并行度、失联数随 `GET /api/plan/:id` 一起返回，SDK 只搬运；
   R26 直接把 `criticalPath(` 列为禁词 —— 两处各算一遍，同一次运行就会有两个「并行度」。
3. **库的异常是英文，不跟 `--lang` 变。** 错误码与消息属于 API，同一条代码路径必须返回同样的
   字符串，否则调用方的分支会随界面语言变化；R24 同样管 `sdk/`（不许自己读 `LANG`）。

为什么还要一个 MCP 适配器：模型消费的是工具表，而不是 SDK 的文档。有了它，「让 agent 调平台」
这件事不需要给每个宿主写一遍胶水，也不需要把平台的知识塞进每次对话。

## 1.68 计划装载归谁

| 要做的事 | 谁做 | 别人怎么做 |
|---------|------|-----------|
| 判断「这份计划能不能跑」 | `core/plan.mjs` 的 `loadPlan(file)` / `checkPlanDoc(doc)` | 只能调它。`ap`、控制台、编排器、`validate-plans.mjs`、SDK 五个调用点全部委托，一条断言（R28）守着 |
| 读台账 | `core/ledger.mjs` 的 `readLedgerFile(stateDir, id)` | 「没跑过」与「读坏了」给同一个答案；`ap`、控制台、`observe` 共用 |
| 终端列宽 | `core/text.mjs` 的 `dw` / `pad` | CJK 算两格；R29 禁止任何调用点再定义 `dw`/`pad`/`width` |

三条硬约定：

1. **顺序是契约。** 协议 strict 必须在补内部 id **之前**：schema 是 `additionalProperties:false`，先塞一个 `id` 就会被如实报 `unknown field`（这条坑真踩过，一开始 `ap plans` 报「13 个计划，13 个不合法」）。图校验必须在 schema **之后**：环与悬空依赖 schema 管不到，只有图这一层看得见——控制台曾经只校验 schema 不校验图，带环的计划在列表里显示正常，点「运行」才死锁。
2. **不抛异常，返回 `stage`。** `'read' | 'schema' | 'graph' | 'ok'`。调用方各按自己的语言退出：CLI exit 2、HTTP 4xx、控制台标红。共用一个 `throw` 会让「文件不存在」和「计划有环」变成同一种错误。
3. **机检两层。** R28/R29 挡「又写了一份」；`core/test/plan.mjs`（17 条断言）挡「唯一那份写错了」——包括顺序反了的反证，以及「裸 `parse` 函数与 `{parse}` 对象必须判出同一结论」。第二条是重构时踩出来的：传错形态不报错，它静默降级成结构性检查，「协议 strict 校验」就成了一句空话。

## 1.70 传输与节点清单归谁

三件事各只有一个落点，谁都不许在别处再写一遍：

| 谁 | 只做什么 | 不许做什么 |
|------|---------|-----------|
| `core/nodes.mjs` | 解析 `nodes.json`（默认 `$DSH_AGENT_HOME/nodes.json`，可用 `DSH_NODES_FILE` 换），给出「连哪台、用哪枚令牌、信哪张 CA、放行谁」；环境变量永远盖得住文件 | 不做连接，不重试，不判断节点死活 |
| `core/tls.mjs` | 读证书与开关，产出服务端/客户端的选项；`describeServerTls` 供 `/health` 自述；`checkPin` 校验指纹 | 不建连接，不管业务 |
| `deploy/certs.mjs` | 用 openssl 生成 CA + 叶子证书，收集 SAN，打印两端片段 | 不替你改配置，不读令牌 |
| `deploy/ssh.mjs` | 找可用的 ssh（判据是 `ssh -V` 真报版本，不是文件存在）、拼远端命令、上传、在节点本机探健康 | 不读配置（`DSH_SSH_*` 只在 `core/nodes.mjs` 解析，R33），不选通道（那是 `push-mac.mjs` 的事） |

七条硬约定：

1. **声明了要加密就必须加密。** `DSH_TLS_REQUIRE=1` 而没有证书时抛 `tls_required`（进程起不来），绝不静默退成明文——否则「看起来开了 TLS」比明说没开更危险。
2. **对外两口的 TLS 参数只算一次。** `nodes/mac/agent.mjs` 启动时算一次 `serverTls()`，8800 与 8767 全用它。各自读一遍环境变量，迟早出现「API 是 https、事件流还是明文」这种半瘫状态（R32 就是挡这个）。8765 只绑 `127.0.0.1`、保持明文：跨机流量由 `tailscale serve` 终结 TLS，本机环回不加密。
3. **地址不写死在代码里。** 默认值只有本机回环；跨机要显式配。R30 把「源码里出现 `192.168.x.x` 或形如 `gw-xxxxxxxx` 的令牌」判成违规，因为写死一个内网地址等于把某个人的局域网当成产品默认值。

4. **脚本自己找 node，不指望 PATH。** `swap.sh` / `install.sh` 里有一份 `find_node()`：先试 `AP_NODE`、`~/.local/bin`、brew、`~/.volta`，再试 nvm / fnm / asdf 的版本目录，最后才 `command -v node`。通过执行口跑时继承节点自己的 PATH（含 node），通过 ssh 跑时是 sshd 的非登录 shell（`PATH=/usr/bin:/bin:/usr/sbin:/sbin`）——「没找到」不能报成「没装」，否则人会去重装一遍。同一段脚本里还有个 zsh 的坑：**局部变量不能叫 `path`**（R35），因为 zsh 把它和 `PATH` 绑定，赋成 `/health` 之后同一个函数里的 `curl`、`sleep` 全部「找不到」。

5. **重装不许悄悄改信任边界。** `install.sh` 的放行名单按「环境变量 > 已装 plist 现值 > 本机回环」解析，并把用的是哪一种打出来。原来的写法是 `${DSH_GATEWAY_ALLOW:-127.0.0.1,::1}`：顺手再跑一次脚本（比如换令牌）就把放行范围收回本机，表现成「昨天能连、今天突然 403」，而人不会想到是重装改的（R36 挡这个）。反过来也不许无提示地放宽：只有环境变量显式给值才改。

6. **部署通道有两条，选哪条必须说清。** `deploy/push-mac.mjs` 默认 auto：配了 ssh 就先试 ssh，连不上退回执行口，并打印退回原因；`--ssh` 失败就失败，不许偷偷降级。理由是执行口是节点上的 HTTP 服务——节点半死（进程在、端口不通）时它先没，那时 ssh 是唯一的进门方式。

7. **脚本跑在 zsh 上，就没有「按空格切成多个参数」这回事。** `install.sh` 传额外 SAN 时显式写 `--san <值>`（`gen_certs` 两个分支），不用「变量非空才展开」把参数拼出来：zsh 默认关着 `SH_WORD_SPLIT`，整串会变成一个参数，报错看起来却像 `certs.mjs` 的参数解析坏了。bash 里同一行是对的，所以本机 `bash -n` 测不出来（R37 挡这个）。

指纹校验有个容易踩的坑：`checkPin` 只在 `socket.authorized !== false` 时执行。只配 pin 不配 CA 的请求会先因证书不受信而失败，此时若还去比指纹，就会把「不信这张证书」误报成「证书缺失」。

## 1.72 外部 CLI 助手归谁

回答的是「Codex / Claude Code 这类 CLI 怎么接进来」。答案是**声明表 + 一个 runner**：差异只许进
`cli-agents.json`，共同的坑只解决一次。

| 谁 | 只做什么 | 不许做什么 |
|----|---------|-----------|
| `cli-agents.json`（L4 数据） | 声明每个 CLI：怎么拼参数、提示词走 argv 还是 stdin、输出怎么取、缺哪个环境变量、默认权限档 | 不写逻辑；不含令牌；不描述编排（那是计划的事） |
| `core/cli-agents.mjs`（L4） | 校验声明表、找可执行文件（按 PATHEXT 展开）、展开占位符与可选组、起进程、超时/取消、按 `output` 取正文与错误、熔成与 `runtime-shell`/`runtime-acp` 同样的返回形状 | 不认某个 CLI 的专有语义；不判断任务成败（那是编排器与验收） |
| `orchestrator/orchestrator.mjs` / `nodes/mac/agent.mjs` | 看到 `cli:<name>` 就调 runner，**两端同一句** | 不写 `spawn codex` 这类分支（R38） |

三条硬约定：

1. **名字即运行时。** 计划里写 `"runtime": "cli:codex"`，不用在 schema 的 enum 里为每个 CLI 加一项
   ——`task.schema.json` 的 `runtime` 从 enum 改成 `anyOf: [enum, 正则 ^cli:[a-z][a-z0-9_]{1,31}$]`。
   拼错的名字在装载层当场被拒（`stage: 'runtime'`），而不是跑到节点报 `unknown runtime`。
2. **一个 CLI 的开关名是它的方言，不该逼 runner 认识。** `{sandbox}`、`{permission_mode}` 这类占位符
   由 `defaults` 声明即可用。最初的实现只认四个内置占位符，于是整张表装载失败——一个数据文件里的
   新键，把 loader 变成了代码改动，这正是要避免的。
3. **CLI 助手不走 `agents.json`。** 它没有 profile，再叠一层 dsh 会话等于自欺：`_agent = null`，
   台账 `agent_profile` 为空，输出行显示 `agent=-`。权限边界仍然存在，但落点不同——codex 的 `-s`、
   claude 的 `--permission-mode` 来自 `defaults`，且声明表里**不许**出现「跳过全部确认」的开关（R39）。

两条容易忽略的取舍：**默认在本机跑**（二进制装在控制面），只有显式 `affinity: "mac"` 才下发节点
——「这台机器上有 codex」和「这个任务该在那台机器上跑」是两件事。**CLI 自己说没干成就算失败**：
`turn.failed` / `is_error` 即使退出码为 0 也判失败，它比退出码更接近事实。

## 1.5 `core/` 是什么层

`core/` 不是第七层，它是**跨层复用的实现底座**：任何一层都可以 import，但它自己不承载业务判断。
规则很简单——**两个平台都要用、且不含业务决策的**放进 `core/`；只有一个平台要用的放进 `nodes/<平台>/`。

| 模块 | 被谁用 | 只做一件事 |
|------|--------|-----------|
| `core/paths.mjs` | 全部 | 所有路径推导（`REPO` / `AGENT_HOME` / `STATE_DIR` …），脚本里不许再各自算 `HERE` / `ROOT` |
| `core/http.mjs` | 节点 + 控制面 + SDK | 极简 HTTP 服务（强制 `Content-Length`、`TCP_NODELAY`）；客户端只有一个出口 `fetchBytes`（拿字节），`fetchJson` 建在它上（失败不抛异常） |
| `core/config.mjs` · `core/log.mjs` | 全部 | 环境变量读取；每行一个 JSON 的结构化日志 |
| `core/args.mjs` · `core/plan.mjs` · `core/ledger.mjs` | L1 | CLI 解析；计划的**唯一装载点**（`loadPlan` / `checkPlanDoc`：读 → 协议 strict → 补内部 id → 图 → 取名）与图算法/路由；台账读写的唯一实现 |
| `core/text.mjs` | 终端入口（`ap`、`bin/start.mjs`） | 显示宽度与补白（CJK 算两格）；列宽只在这里算，两处各写一份就会差一列 |
| `core/i18n.mjs` | 全部 | 界面语言的唯一解析点：`t(中文, English)` 双写、优先级、`stripLangArgs` |
| `core/gateway-client.mjs` | L1 | 节点 API 客户端（唯一调用方必须是控制面） |
| `core/acp.mjs` · `core/llm-bridge.mjs` | L4 | ACP 驱动与 Anthropic 桥，**两端跑的是同一份文件** |
| `core/worktree.mjs` | L4 | 建/删独立工作树；`git worktree` 只在这里出现 |
| `core/nodes.mjs` | L1 + L3 | 节点清单（`nodes.json`）的唯一解析点：地址、令牌、放行、证书路径；优先级「环境变量 > 清单 > 本机默认」。别处不得自己拼地址或令牌 |
| `core/tls.mjs` | 全部 | TLS 参数的唯一来源：服务端选项、客户端 CA/证书、指纹规整与校验；`attachPinCheck` 是 http 与 sse 共用的引脚检查，`pinnedAgent` 提供「不复用 TLS 会话」的连接池。别处不得自己 `https.createServer` 或自己拼 `rejectUnauthorized` |

这条规则解决的是 v1 的真实问题：同一段 ACP 驱动曾在 Windows 的 `localruntime.mjs` 和 Mac 的
`gateway.py#AcpRuntime` 里各写一遍，改一处忘一处就是两端行为漂移。现在只有 `core/acp.mjs` 一份。

## 2. 为什么 L0 不判「依赖满足」

这不是洁癖，是可靠性结论：

1. **判定必须是确定性的**。依赖是否满足是图上的纯函数（所有前驱是否终态且为 completed）。
   交给 LLM 会得到三种失败：看漏一个前驱、顺序幻觉、同一输入两次给不同答案。前两种会导致任务提前跑或永久卡住。
2. **可重放**。`resume-demo`（崩溃恢复）要从台账重建调度状态；LLM 的判定无法重放，图逻辑可以。
3. **成本**。一个 40 任务的计划每轮调度都要判定 40 次就绪，走 LLM 意味着几十秒延迟和真实费用。
4. **失败要能归因**。任务失败后 `observe.mjs debug` 输出「谁先失败、哪些是级联取消」；级联关系只有图逻辑知道，LLM 只能猜。

同理，**路由也不交给 LLM**：`affinity` 显式声明 → 命中关键词表 → 否则留本地（少一跳）。
理由写在日志里（`route win-a -> windows (explicit runtime in plan)`），可审计。

## 3. 所有权表（谁能写什么）

| 对象 | 所有者 | 规则 |
|------|--------|------|
| `plan` | L0 写，L1 读 | 其他层不许碰；L2 只校验格式 |
| `task.status` | L1 / L3 各持自己的视图 | 谁也不许改对方的名字；跨机器只有 HTTP 一条路 |
| `route` | **仅 L1** | 节点一旦参与路由，横向加节点就会打架 |
| `execution_id` | **仅 L3** | 每次尝试新建一个；task_id 保持不变 |
| `event.seq` | 产生该事件的节点 | `event_id = node_id#seq`（如 `mac-mini-01#42`），全局唯一，天然可排序 |
| `error_class` | **仅 L2 的 classifyError/classify_error** | 禁止任何一侧内联判定（R4 断言把这条变成机器检查） |
| `artifacts` | L3 登记，L1 拉取 | L2 只描述格式（path/size/sha256） |

## 4. 协议契约（L2 的四个硬约定）

1. **字段封闭**：五份 schema 都是 `additionalProperties:false`。出站 `strict=true`（未知字段即错），入站 `strict=false`（未知字段只记 warning，其他照拒）——老节点不会因为新字段立刻崩，新控制面写错字段立刻暴露。
2. **状态机**：`pending → queued → running → (verifying) → completed | failed | cancelled`，外加可恢复的 `suspect`（心跳丢失，**不等于失败**）。非法跃迁由 `canTransition` 拒绝。
3. **错误四分类**：`timeout`(可重试) / `network`(可重试) / `tool`(可重试) / `semantic`(不可重试) / 其余 `unknown`(不重试)。规则是**有序**的，先匹配先返回；两端实现必须逐字节一致。
4. **重试**：`base_ms 2000`、`max_ms 20000`、`max_attempts 3`、`jitter 0.5`，指数退避 `min(max_ms, base_ms * 2^(attempt-1))`。`semantic` 默认不重试，除非计划显式 `retry_on_validation: true`（断言类失败允许重写一次）。

**双实现同步**：`semantic.mjs` 与 `semantic.py` 必须给出逐字节相同的输出。用 `node protocol/test/parity.mjs` 验证（当前 32/32 identical，含冷启动 `$ref` 用例）。

## 5. 一条任务走完六层

```
L0  plans/x.json  {"tasks":[{"task_id":"mac-a","prompt":"...","runtime":"dsh_next"}]}
 │
L1  loadPlan()  → L2 parse("plan", raw, strict:true) → 归一化/校验/默认值
 │  readyTasks()  图逻辑判就绪（不调 LLM）
 │  route()       affinity → 关键词 → 留本地，打日志
 │  POST 192.168.1.2:8800/submit_task   {task_id,prompt,runtime,timeout_s,attempt,rerun}
 │
L3  /submit_task → L2 parse("task", doc, strict:false) → INSERT 台账 → 入队
 │  worker 取任务 → L4 AcpRuntime.spawn("dsh --profile acp")
 │
L4  spawn → initialize → session/new{cwd} → session/prompt → 收 session/update
 │  超时/崩溃 → 杀进程组 → 如实上报
 │
L5  agent 干活，写文件到 cwd；L3 收尾 snapshot_artifacts()（sha256 全量）
 │
L3  emit("task.completed") → event_id = mac-mini-01#<seq>，classify_error 写 error_class
 │
L1  轮询 /get_result → Validator 判 expect/expect_regex（「跑完了」≠「跑对了」）
 │  L2 canTransition + classifyError → 决定重试还是终结 → 落台账
 └  observe.mjs progress/pull/debug 做进度、产物回传、日志分析
```

## 6. 边界如何被验证

`protocol/check-boundaries.mjs` 把 `boundaries.json` 的 38 条规则编译成 492 条断言（支持 `a{b,c}d` 展开、目录递归、`must: present|absent`、`except` 允许某几个文件例外），失败即非零退出。

| 规则 | 断言内容 |
|------|---------|
| R1 | 路由只在控制面：`nodes/mac/agent.mjs` 内不得出现平台标记表 |
| R2 | 计划只属决策层：只有 `plans/` 有 plan JSON |
| R3 | runtime 只能由适配层启动：控制面与 `ap` 不得出现 `AcpSession` / `runAcpOnce` / `spawnEntry` / `--profile` |
| R4 | 错误分类必须走语义层：`nodes/mac/agent.mjs` 与 `orchestrator.mjs` 都必须调用 classify |
| R5 | 节点被动：`nodes/mac/agent.mjs` 不得向控制面发起请求 |
| R6 | 凭据不得进协议层：`protocol/` 内不得出现 token/Bearer |
| R7 | 语义引擎必须声明 `PROTOCOL_VERSION` |
| R8 | 每份 schema 必须有 `dsh://protocol/<kind>/1.0.0` 内部 id |
| R9 | 节点不得自己判验收：`nodes/mac/agent.mjs` 内不得出现 `validate`/`validatePlan` |
| R10 | SSE 帧格式只在一处：控制面不得自己拼 `text/event-stream` |
| R11 | 节点不得替控制面下结论：`nodes/mac/agent.mjs` 内不得出现 `verdict:` |
| R12 | 控制面不得铸造/续期租约：不得出现 `startLease(` 或 `lease_until =` |
| R13 | `suspect` 不得进终态集合：`core/plan.mjs` 与 `store.mjs` 的 TERMINAL 列表 |
| R14 | 失联必须让人看见：`observe.mjs` 必须提到 `suspect` |
| R15 | `git worktree` 只能出现在 `core/worktree.mjs`：各层不得自己拼 git 命令 |
| R16 | 建树失败必须报 `worktree_unavailable`：不得静默回落到共享工作区 |
| R17 | 落盘只在一处：`nodes/mac/agent.mjs` 内不得出现 `createWriteStream` |
| R18 | 上传白名单必须是目录 + 分隔符比较：`nodes/mac/upload.mjs` 必须出现 `path.sep` |
| R23 | 「谁来跑」只有一处判定：控制面与节点不得出现 `default_agent` / `agents.json`（含注释） |
| R24 | 语言解析只有一处：不许自己读 `LANG` / `AP_LANG` 环境变量，一律走 `core/i18n.mjs` |
| R25 | 一键启动只做控制台做不到的四件事：`bin/start.mjs` 不得出现 `orchestrator.mjs` / `AcpSession` / `text/event-stream` |
| R26 | SDK 只当客户端：`sdk/` 内不得出现 `orchestrator.mjs` / `core/ledger.mjs` / `AcpSession` / `criticalPath(` |
| R27 | MCP 适配器只往 stdout 写帧：`sdk/mcp.mjs` 内不得出现 `console.log(` |
| R28 | 计划装载只有一个判断点：五个调用点不得自己调 `validatePlan(` / `checkGraph(`（顺序与层次漏一层，坏计划就会看起来可执行） |
| R29 | 终端列宽只有一个实现：`bin/ap.mjs` 与 `bin/start.mjs` 不得自己定义 `dw` / `pad` / `width` |
| R30 | 节点地址与令牌只有一处来源：各层不得出现 `192.168.x.x` 或形如 `gw-xxxxxxxx` 的硬编码令牌（注释里的举例也会被拦——规则不做豁免，免得「只是注释」变成后门） |
| R31 | TLS 只在 `core/http.mjs` / `core/tls.mjs` 实现：别处不得 `https.createServer(` 或自己拼 `rejectUnauthorized:` |
| R32 | 对外两口共用一份 TLS 参数：`nodes/mac/agent.mjs` 不得自己读 `DSH_TLS_CERT` / `DSH_TLS_KEY` |
| R33 | ssh 配置只有一处来源：各层不得自己读 `DSH_SSH_*`（`core/nodes.mjs` 例外） |
| R34 | ssh 可执行文件路径只出现在 `deploy/ssh.mjs`：别处不得写死 `ssh.exe` / `/usr/bin/ssh` |
| R35 | mac 侧脚本是 zsh，不许用 `path` 当局部变量名：zsh 里 `path` 与 `PATH` 是同一个东西，赋成 `/health` 会让函数里的 `curl` 与 `sleep` 全部「找不到」（bash 里同样的代码是对的，本机测不出来） |
| R36 | 重跑 `install.sh` 不许把放行名单悄悄收回本机：白名单按「环境变量 > 已装 plist 现值 > 本机回环」解析并打印来源。否则「昨天能连、今天突然 403」会被当成故障去查网络，而实际是重装改的 |
| R37 | mac 侧脚本是 zsh，默认不做单词切分：不许用「变量非空才展开」把多个参数一次拼出来（那是 bash 习惯）。`${DSH_TLS_SAN:+--san "$DSH_TLS_SAN"}` 在 zsh 里整串变成一个参数，`certs.mjs` 报「未知选项 --san DNS:...」——看起来像参数解析坏了，实际是 shell 差异 |
| R38 | 外部 CLI 助手只许有一份实现：编排器、节点、`ap`、启动脚本与 `deploy/` 都不得自己 `spawn codex` / `claude`（超时、取消、输出截断、Windows `.cmd` shim 各写一遍，三份里必然有两份是错的） |
| R39 | CLI 助手不许绕开权限边界：声明表与 runner 里不得出现 `dangerously-skip-permissions`、`bypassPermissions`、`--yolo` 这类开关（那等于把只读评审变成全权） |

R4 曾经写成 absent（「不得内联四分类名单」），结果语义层自己也被判违规——**规则也要检查自洽性**，已改为 present。

## 7. 扩展动作（照这个顺序做就不会破坏边界）

- **加一台执行节点**：Mac 上复制 `~/AgentPlatform/app`（含 `core/` 与 `protocol/`）→ 改 `DSH_NODE_ID` 与监听端口 → L1 台账加节点地址 → **不动 L0/L2**。节点不含路由逻辑，所以能横向加。
- **换 runtime**：写一个新的 L4 适配器（`nodes/*/runtime-*.mjs`），实现「spawn→握手→prompt→收流→取消→销毁」；L1 的验收与重试逻辑不变。若对方是个命令行程序（Codex、Claude Code 这类），**不要写第六个适配器**——在 `cli-agents.json` 加一项，计划里写 `runtime: "cli:<name>"`；只有它「不是起一个进程」时才回来写适配器。
- **加一个助手**：在 `agents.json` 里加一项（profile + 可选的权限叠层 + capabilities），需要自动分派就在 `rules` 里加一条正则；**不动控制面与节点**。叠层里若写 `defaultPreset`，同一个文件必须把那个 preset 定义出来（`core/test/agents.mjs` 会查）。
- **加字段**：改 `schemas/*.json` + 双端 `semantic` 镜像 + 加 corpus 用例 → `parity.mjs` 必须仍全绿 → 再动 L1/L3。
- **加状态**：只改 `semantics.json` 的 status 表与 `canTransition`，其他层从语义层读，不得硬编码枚举。

## 8. 已知边界与未做项（别以为是 bug）

- **隔离不等于合并**：`isolate` 让任务在独立工作树上跑，但没有任何自动合并/冲突检测；改动留在 `dsh/<task>` 分支上，合由人或 agent 决定。
- **工作树不自动回收**：任务结束目录还在（删了目录但分支丢了提交更糟），要靠 `cli.mjs worktree <task> --remove` 或 `listOwn`+prune 手动收。
- **重跑不继承上次的执行参数**：同名 `task_id` 在不同计划间会复用（两个计划都有 `verify` 很正常），节点按「本次请求的值」重置 `cwd` 等字段，绝不沿用上一次那一行。这条曾经造成「文件明明在，`test -f` 却稳定 exit=1」。
- **`run` 默认是恢复不是重来**：台账 `runtime/state/<plan_id>.json` 已终态的任务不会重新执行（断线恢复靠它），要重来请删台账或换 `--state` 目录。
- **`suspect` 有默认处置，但不是「超时即失败」**：默认按证据升级（忘了→重排、到预算→请节点取消、取消也要不回来→`orphaned`），见 1.47。仍然没有「失联超过 N 分钟就判 `failed`」这种策略——`failed` 声称我们知道结果，那在副作用未知时不成立。要退回纯人工观察用 `ORCHESTRATOR_SUSPECT_POLICY=off`。
- **TLS 是可选但一旦声明就强制**：8800 与 8767 都能起 HTTPS（`deploy/certs.mjs` 生成本地 CA），`DSH_TLS_REQUIRE=1` 时缺证书直接失败。默认仍是明文 HTTP + 只放行本机回环——因为默认配置不该替用户决定信任谁。
- **Planner 是主动不做的**：按用户对调度层的重新定位（多任务进度、产物传输、日志分析），自动拆解与重规划不在本层范围。
