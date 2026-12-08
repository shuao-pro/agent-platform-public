# ap · 命令行
中文 | [English](./CLI.en.md)

`ap` 是这套平台的唯一入口：写计划 → 跑 → 看 → 收产物 → 部署，一条命令走完。

```bash
ap plans                     # 有哪些计划，跑过没有，跑到哪
ap run verifying-e2e         # 跑一个计划（计划名直接给）
ap watch verifying-e2e       # 一直盯着这次运行
ap debug verifying-e2e       # 为什么慢、慢在哪条链
ap console                   # 起 Web 控制台
```

## 为什么要有它

在这之前，每个动作都是一个独立脚本：编排器、`observe.mjs`、`cli.mjs`、`validate-plans.mjs`、`deploy/*`。
它们各自的参数都不一样，路径要手写全，人也记不住，脚本里也不好串。

`ap` 只做三件事：

1. **收成一张表**——`ap <动作>`，统一的 `--help` 与退出码；
2. **解析计划名**——`ap run demo-pipeline` 就够了，不用背 `orchestrator/plans/` 前缀；
3. **委托，不重写**——调度在 `orchestrator.mjs`，统计在 `observe.mjs`，节点接口在 `cli.mjs`。

> 第 3 条是硬约束，不是客气话。两个入口各算一遍「并行度」，比没有入口更糟：同一次运行会给出两个答案。
> 边界规则 R3 与 R10 现在也覆盖 `bin/ap.mjs`——它同样不许自己 spawn acp、不许自己拼 SSE。

## 调用方式

```bash
node bin/ap.mjs help          # 免安装，仓库里直接可用
npm i -g .                    # 装一个 ap 到 PATH（bin/ap.mjs）
ap help                       # 之后任意目录都能用
```

仓库里的 `npm run ap -- plans` 等价于 `node bin/ap.mjs plans`。

## 命令总表

| 命令 | 做什么 | 等价于 |
| --- | --- | --- |
| `ap run <计划> [--reset]` | 从头跑计划，前台输出即编排器日志；旧台账自动存档 | `node orchestrator/orchestrator.mjs run <文件>` |
| `ap resume <计划>` | 接着台账续跑，不重跑已完成 | `… orchestrator.mjs resume <文件>` |
| `ap status <计划>` | 台账里每个任务的状态 | `… orchestrator.mjs status <文件>` |
| `ap plans` | 计划一览：任务数、台账进度、校验结果 | 无（读文件与台账） |
| `ap validate [计划…]` | 校验计划；不带参数校验全部 + 负样本 | `node orchestrator/validate-plans.mjs` |
| `ap progress <计划>` | 进度条 + 每任务状态 | `node orchestrator/observe.mjs progress <文件>` |
| `ap watch <计划>` | 同上，持续刷新 | `… observe.mjs progress <文件> --watch` |
| `ap debug <计划>` | 时间线 · 墙钟 · 并行度 · 关键路径 | `… observe.mjs debug <文件>` |
| `ap pull <计划>` | 把节点产物拉回本地 | `… observe.mjs pull <文件>` |
| `ap artifacts <计划>` | 列出已落盘产物 | `… observe.mjs artifacts <文件>` |
| `ap start [--port] [--no-open] [计划名]` | 一键启动控制台：选端口 → 等就绪 → 开浏览器 | `node bin/start.mjs` |
| `ap console` | 起 Web 控制台 | `node orchestrator/console/server.mjs` |
| `ap node <子命令>` | 节点客户端（提交/等待/日志/产物/验收…） | `node orchestrator/cli.mjs …` |
| `ap agents [--plan <计划>]` | 助手声明表与规则；带 `--plan` 看每个任务派给谁 | 无（读 `agents.json`，选择逻辑在 `core/agents.mjs`） |
| `ap nodes` | 看现在连的是哪台节点、令牌/CA 从哪来、放行了谁 | `--json` |
| `ap doctor` | 体检：node、目录、计划、台账、节点、端口 | 无 |
| `ap deploy check` | 端到端四层健康检查 | `node deploy/check.mjs` |
| `ap deploy push` | 打包上传并热切换 Mac 节点（优先 ssh） | `node deploy/push-mac.mjs` |
| `ap selfcheck [计划名]` | 跑全部计划并核对 EXPECT 表 | `node orchestrator/selfcheck.mjs` |
| `ap test [过滤词]` | 跑 `test:all`（与 CI 同一条链） | `npm run test:all` |
| `ap version` | 版本、协议版本、node、仓库路径 | 无 |

## 计划名怎么给

三种写法都认，等价：

```bash
ap run demo-pipeline                              # plans/demo-pipeline.json
ap run demo-pipeline.json                         # 当前目录下这个名字
ap run orchestrator/plans/demo-pipeline.json      # 完整路径
```

找不到时不会闷着：

```text
$ ap run nope
ap: 找不到计划 nope
    用法: ap run <计划>
    计划: artifact-e2e, auto-route, demo-pipeline, …
```

## 逐条说明

### ap run / resume / status

```bash
ap run demo-pipeline                 # Ctrl+C 停；台账在 runtime/state/<plan_id>.json
ap resume demo-pipeline              # 断点续跑：已完成的不再跑一遍
ap run demo-pipeline --reset         # 台账里还有没结束的任务，但确定要重跑
ap status demo-pipeline
```

`run` 是前台阻塞的：编排器的输出原样接到你的终端，所以「为什么这个任务卡住了」能直接看见。
要后台常驻就用 `ap console`——它 spawn 的也是同一个编排器。

`run` 与 `resume` 的分工靠台账（`runtime/state/<plan_id>.json`）划清，所以 `run` 动手前先看一眼台账：

| 台账现状 | `ap run` 的行为 |
| --- | --- |
| 没有台账 | 直接跑 |
| 全部任务已结束（completed / failed / cancelled） | 旧台账存档为 `<plan_id>.prev.json`，然后从头跑 |
| 还有没结束的任务（pending / submitted / running / suspect） | 拒绝，退出码 2，并指向 `ap resume <计划>` |
| 加 `--reset` | 无条件存档后从头跑（放弃跟踪那些没结束的任务） |

不加这一步的话，「对一个已经跑完的计划再 `ap run`」会被编排器读成「全完成」直接退出——
看起来 0.4 s 成功，其实一个任务都没派。存档而不是删除，是因为上一轮台账是排障证据。

```text
$ ap run demo-pipeline
ap: 台账已存档为 demo-pipeline.prev.json，本次从头跑（上轮 completed 4/4；想续跑用 ap resume）
```

`status` 的输出：

```text
plan verifying-e2e state=D:\src\agent-platform\runtime\state\verifying-e2e.json
{"completed":2,"failed":1}
  mac-pass      completed  gw=mac-pass
  mac-fail      failed     gw=mac-fail
  win-pass      completed  gw=-
```

### ap plans

```text
  计划                    任务  台账
  fail-propagation        3     3/3 · 失败 1 · 取消 1
  parallel-mixed          4     4/4
  sse-latency             10    未跑
  verifying-e2e           3     3/3 · 失败 1

  13 个计划，全部通过协议校验
```

「未跑」和「跑到一半」是分开显示的：前者没有台账，后者会写出 `跑 2 · 待验收 1` 这样的字段。
`--json` 输出同样的行，给脚本用。

### ap validate

```bash
ap validate                          # 全部计划 + plans/invalid/ 负样本（负样本必须被拒）
ap validate verifying-e2e            # 只校验一个
ap validate verifying-e2e --verbose
```

不带参数时委托给 `validate-plans.mjs`，把「正向全过 + 负样本全拒」两个方向都验一遍——
只跑正向的话，一个永远返回 ok 的校验器也能骗过 CI。

### ap progress / watch / debug

```text
$ ap progress verifying-e2e
plan verifying-e2e  [###################.........] 2/3  1 bad
wall 3.8s (final)

  completed mac-pass mac    2.2s x1  deps=-            contains "VERIFY_MAC_PASS_7f3a"
  failed    mac-fail mac    3.8s x1  deps=-            validation failed | missing "expected_but_absent_9c1e"
  completed win-pass win   107ms x1  deps=-            contains "VERIFY_WIN_PASS_2b8d"

critical path mac-fail  (3.8s)
```

`debug` 是「为什么慢」的入口：时间线给事件先后，墙钟与并行度给效率，关键路径给真正决定总时长的那条链。
它和 Web 控制台共用同一份统计实现（`core/plan.mjs` 的 `runStats` / `criticalPath`），所以两边数字一定一致。

> 失联（`suspect`）在界面上写的是「不知道」，不是「失败」——那是两件事，混了就会把副作用重放一遍。

### ap pull / artifacts

```bash
ap pull verifying-e2e            # 从节点拉回到 runtime/artifacts/<plan_id>/<task_id>/…
ap artifacts verifying-e2e       # 只看已经拉下来的
```

落盘只有一处实现（`orchestrator/artifact-pull.mjs`），CLI 与控制台都调它——边界规则 R21 钉着这件事。

### ap start

`ap console` 只管监听；「端口被占怎么办、什么时候算起好了、要不要开浏览器」它都不管。`ap start` 补的正是这四件事：

```bash
ap start                        # 起在 8790（被占就往后找），并打开浏览器
ap start --port 8791 --no-open  # 换端口、不开浏览器
ap start --check                # 只体检：node / 端口 / 计划 / 节点
ap start verifying-e2e          # 控制台就绪后顺手把这个计划跑起来
```

三层包装，任选其一（等价）：

```bash
node bin/start.mjs     # 哪个平台都一样
./start.sh             # macOS / Linux
start.cmd              # Windows 双击（纯 ASCII，老代码页也能跑）
```

被占用时不是栈，而是一句话加占用者，然后**自动换到下一个空闲端口**（连续 20 个都被占才退出 1）：

```text
! 8790 已被占用（38176 C:\nvm4w\nodejs\node.exe C:\Users\…\proxy.mjs），改用 8791
```

启动成功后打印六行，其中「计划 13 个」是控制台真正扫到的数量：

```text
  console ready · 2.0.0

  url     http://127.0.0.1:8792/
  state   D:\src\agent-platform\runtime\state
  plans   13 · D:\src\agent-platform\orchestrator\plans
  node    http://192.168.1.2:8800
  run     enabled (Run / Stop in the UI work)
  log     D:\src\agent-platform\runtime\logs\start-2026-12-07T17-41-16.log
```

它**不跑计划**：带计划名时也只是 `POST /api/plan/<id>/run`，和界面上的 Run 按钮同一条路。所以同一时刻只有一个调度器在写台账（`boundaries.json` 的 R25 机检）。

`Ctrl+C` 收尾并释放端口；退出码：0 正常关闭 / 1 起不来 / 2 参数写错。

### ap console

```bash
ap console                                  # http://127.0.0.1:8790
ap console --port 8791
ap console --host 0.0.0.0 --port 8792       # 局域网可看（此时自动禁用运行/停止）
ap console --no-run                         # 只读模式
```

默认端口 8790。被占用时不会甩一个 EADDRINUSE 栈，而是**说清被谁占了**再退出 1：

```text
$ ap console
console: 端口 8790 已被占用（38176 node.exe …\tailscale-web\proxy.mjs）
console: 换一个端口：ap console --port 8791，或先停掉占用者
```

占用者查询在 `core/ports.mjs`（argv 全写死，只接受一个整数端口），
`ap doctor` 的「控制台端口」也用同一份——同一个问题只查一次、只有一种说法。

细节见 README 的「Web 控制台」一节。

### ap nodes

`ap node` 是「绕过编排器直连节点」，`ap nodes` 是「我到底连的是哪台、凭什么信它」——两件事，别混。

```text
$ ap nodes
清单 D:\src\agent-platform\runtime\nodes.json（不存在，用默认值）
  节点        （未指定）
  地址        http://127.0.0.1:8800
  令牌        没有
  CA          （未配置）
  pin         （未配置）
  监听        0.0.0.0:8800
  放行        127.0.0.1, ::1
  ssh         （未配置，部署只能走执行口）
```

配了清单之后（`$DSH_AGENT_HOME/nodes.json`）：

```text
$ ap nodes
清单 D:\src\.tmp-nodes-demo\nodes.json
  节点        mac-mini
  地址        https://mac-mini.local:8800
  直连        https://mac-mini.local:8767
  令牌        没有
  CA          D:\src\.tmp-nodes-demo\certs\ca.pem
  pin         3f9a…c0503
  监听        0.0.0.0:8800
  放行        100.64.0.10, 192.168.1.2
  ssh         you@<mac-host>:22  私钥 C:\Users\you\.ssh\id_ed25519
  ! 没有令牌（GW_TOKEN 或 nodes.json 的 token_env 都没给）
```

清单长这样（相对路径按清单所在目录解析，所以证书放它旁边就行）：

```json
{
  "version": 1,
  "self": "mac-mini",
  "nodes": {
    "mac-mini": {
      "url": "https://mac-mini.local:8800",
      "wire": "https://mac-mini.local:8767",
      "ca": "certs/ca.pem",
      "pin": "<sha256 hex>",
      "token_env": "GW_TOKEN",
      "bind": "0.0.0.0",
      "port": 8800,
      "allow": ["<control-plane-ip>"],
      "ssh": { "host": "<mac-host>", "user": "you", "key": "C:/Users/you/.ssh/id_ed25519" }
    }
  }
}
```

优先级是「环境变量 > 清单条目 > 内建默认（`127.0.0.1:8800`，放行只有回环）」。三件容易踩的：

- **文件里别写令牌**，写 `token_env` 指到环境变量名；直接写 `token` 也能用，但会多一条警告（文件可能被提交）。
- **清单解析失败是错误，不是「没配置」**：写坏 JSON 会 `✗`，因为静默回落默认值会让你以为连的是 A 其实是 B。
- **`https` 却没 CA 也没 pin** 会警告：那种情况请求会以 `cert_untrusted` 失败，不是静默接受。

`--json` 给脚本用（令牌打 `***`、CA 打 `<set>`）。`ap doctor` 的「节点地址」行读的是同一份结论，所以两处永远一致。

### ap deploy check / push

`ap deploy push` 把这份代码打包送到 Mac 节点并热切换。传输有两条路：**ssh**（优先）和**执行口**（HTTP 分段上传）。

```bash
ap deploy check              # 端到端检查（本机桥 → 节点 → 直连通道 → ssh → 协议）
ap deploy push               # 默认 auto：配了 ssh 就先试 ssh，连不上退回执行口
ap deploy push --ssh         # 只用 ssh；没配或连不上直接失败，不偷偷退回
ap deploy push --http        # 只用执行口
ap deploy push --check       # 推完顺手跑一遍 check
ap deploy push --no-swap     # 只上传，不热切换
```

第一行就写明走了哪条通道、以及为什么：

```text
$ ap deploy push --check
通道 ssh（nodes.json 配了 ssh，优先试它）
PACKED   128 个文件 4211 KB
UPLOADED app.tgz 182331 B sha256 6f1c… → /Users/you/AgentPlatform/staging
UNPACKED → app/
SWAP_OK  3.4s
```

auto 退回执行口时会把原因打出来（`ssh 连不上：Permission denied (publickey,password,keyboard-interactive)`）——
「悄悄换了通道」比「换通道」本身更难查。

清单里配 ssh（相对路径按清单所在目录解析）：

```json
"ssh": {
  "host": "<mac-host>",
  "user": "you",
  "port": 22,
  "key": "C:/Users/you/.ssh/id_ed25519",
  "remoteShellKind": "posix"
}
```

四件容易踩的：

- 私钥有口令时 ssh 会等交互输入，在 CI 或 agent 会话里等于卡死。去掉口令（`ssh-keygen -p -f <key> -N ''`），或起 ssh-agent 并让 `SSH_AUTH_SOCK` 指过去。
- `remoteShellKind: "cmd"` 是给「远端默认 shell 是 cmd.exe」的节点用的；此时远端命令里不能出现双引号——`deploy/ssh.mjs` 会直接报错，不去猜 cmd 的转义规则。
- 走 ssh 时节点**本机**要有 `curl`（健康检查在远端跑：`curl -sS -m 8 http://127.0.0.1:8800/health`，TLS 时加 `-k`——那是存活判断，不是信任判断）。
- ssh 进来是 sshd 的**非登录 shell**，`PATH` 里通常没有 `node`（实测那台 Mac 只有 `/usr/bin:/bin:/usr/sbin:/sbin`）。`deploy/mac/swap.sh` 与 `install.sh` 里的 `find_node()` 会自己找：`AP_NODE` → `~/.local/bin` → `/opt/homebrew/bin` → `~/.volta/bin` → nvm / fnm / asdf 的版本目录 → 最后才 `command -v node`。node 装在别处就 `AP_NODE=/path/to/node ap deploy push` 指过去。报错写的是「找不到 node」而不是「没装 node」——这两件事要分开说，否则人会去重装一遍。

Windows 上 ssh 客户端要挑：系统自带的 `C:\Windows\System32\OpenSSH\ssh.exe` 实测任何参数都 exit 255、零输出；能用的那份是 `C:\Program Files\Git\usr\bin\ssh.exe`。
`deploy/ssh.mjs` 按「Git → Program Files → System32 → PATH」顺序试，判断依据是 `ssh -V` 真的报出版本号，而不是「文件存在」。

### ap node

```bash
ap node                      # 打印子命令表
ap node health               # 节点健康、租约参数、协议版本
ap node submit "<prompt>"    # 直接向节点提一个任务（绕过计划图）
ap node wait <task_id>       # 等它结束
ap node logs <task_id> 50
ap node list 20
```

`ap node` 就是 `orchestrator/cli.mjs`，一个字不改。它是「绕过编排器直连节点」的后门，
排障时很有用，正常调度请不要用它。

### ap agents

「任务落哪台机」由 `runtime` 决定，「交给哪个助手」由 `agents.json` 决定。这一条命令只显示后者：

```text
$ ap agents
  声明表 D:\src\agent-platform\agents.json
  默认   coder

  * coder     profile=acp     capabilities=read,write,shell,git,web
    patch     -
    说明      默认执行者：能改仓库、能跑命令
    reviewer  profile=acp     capabilities=read,shell,git
    patch     D:\src\agent-platform\deploy\profiles\review.yml
    说明      只读评审：能读文件、能跑测试，写操作在 profile 层被拒

  规则 review      -> reviewer  prompt=/^(?:review|audit|审查|评审|检查代码|评估一下)/i
```

`*` 是默认助手。`patch` 显示的是展开后的绝对路径，文件不存在会单独标出来（那是配置错，不是警告）。

`--plan` 会走一遍真正的选择逻辑，告诉你某个计划里每个任务最终派给谁：

```text
$ ap agents --plan verifying-e2e
  …
  计划 verifying-e2e 的分配：
    mac-pass        coder     runtime=dsh_next  (default_agent)
    mac-fail        coder     runtime=dsh_next  (default_agent)
    win-pass        -         runtime=local_shell(shell runtime (no agent))
```

括号里是理由，四种取值：`explicit`（任务自己写了 `agent`）、`rule <名字>`（规则命中）、
`default_agent`（回落）、`shell runtime (no agent)`（`shell` 不起 ACP 会话，记一个助手只会让台账说谎）。

`--json` 给脚本用，含每个 agent 的 `profile` / `patch` / `patch_exists` / `capabilities`。

这里**不重算**关键词路由也不另写规则表：`runtime` 直接调 `core/plan.mjs` 的 `routeTask`，
助手直接调 `core/agents.mjs` 的 `selectAgent`——抄一份的话，`ap agents` 说 coder 而真正派发是 reviewer，
比没有这条命令更糟。有 `✗`（声明表不合法、patch 缺失）时退出码 1；只是某个 profile 在本机不存在算提醒。

### ap doctor

```text
$ ap doctor
  ✓ node        v24.21.0
  ✓ 代码目录    D:\src\agent-platform · v2.0.0
  ✓ 数据目录    D:\src\agent-platform\runtime\state
  ✓ 计划        13 个 · 协议 1.0.0 校验通过
  ✓ 台账        9 份 · 0 个在飞
  ✓ 助手        2 个 · 默认 coder · 1 条规则
  ! 适配器      2 个 · codex, claude · codex 缺 FREELLMAPI_API_KEY
  ✓ 节点        http://192.168.1.2:8800 · 2 worker
  ! 控制台端口  8790 已被占用（3012 C:\Program Files\nodejs\node.exe C:\src\proxy.mjs）

doctor: 全部通过
```

`✓` 通过、`!` 提醒、`✗` 失败；只有 `✗` 让退出码变成 1。
节点不可达只是提醒：本地计划(`local_*`)照常能跑，只是远程任务会等。

「助手」一行查的是 `agents.json`：声明表不合法、`patch` 指向的文件不存在都是 `✗`（那样派发一定失败）；
某个 `profile` 在本机不存在只是 `!`——这台机器可能只跑本地任务，远端节点自己会验。
「适配器」一行查的是 `cli-agents.json`：没声明是 `✓`（只用内置运行时）；声明了但二进制找不到是 `!`（只剩内置运行时可用，真要跑那个 runtime 会在提交时硬失败 `cli_agent_not_installed`）；
装了却缺它声明的环境变量（比如 codex 的 `FREELLMAPI_API_KEY`）只是 `!`——那是这台机器的环境，不是配置错误。

端口被占用会连占用者一起打出来（`core/ports.mjs`），不用再自己去翻 `netstat`。

### ap test

```bash
ap test                  # 跑 test:all 的全部 30 步，失败即停
ap test console          # 只跑名字里含 console 的那一步（子串匹配）
ap test lease
```

用的是 `package.json` 的 `test:all`，与 CI 同一条链，不另立一份清单。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 跑失败了（测试红、校验不过、编排器有任务失败） |
| 2 | 用法错误（未知动作、计划名不存在、缺子命令） |

被委托的命令退出码原样透传——脚本里 `ap run … && ap pull …` 才能按预期短路。
`Ctrl+C` 会转给子进程，不会留下孤儿进程。

## 外部 CLI 助手（`cli:<name>`）

计划里的 `runtime` 除了内置的四个，还可以写 `cli:<name>` —— `name` 就是 `cli-agents.json` 里的键：

```json
{ "task_id": "review", "runtime": "cli:claude", "prompt": "只读评审 docs/CLI.md，列出不一致处",
  "model": "claude-sonnet-4-5", "expect": "REVIEW_DONE", "timeout_s": 600 }
```

- 怎么起进程是**数据**（`cli-agents.json`），怎么跑只有一份实现（`core/cli-agents.mjs`）；加一个 CLI 只加一段 JSON。
- 默认在本机跑（二进制装在控制面）；显式写 `"affinity": "mac"` 才下发到节点。
- `model` 只对外部 CLI 有意义（codex `-m` / claude `--model`），内置运行时忽略它。
- 声明表写错、二进制找不到、缺它声明的环境变量，都在**派发前**失败并说清缺什么；跑起来之后 CLI 自己报 `turn.failed` / `is_error` 也算失败（退出码 0 也一样）。
- 先跑 `ap doctor` 看「适配器」一行，或 `ap agents` 看内置助手——两者是两套东西，CLI 助手不经过 `agents.json`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `AP_NODE` | 真 node 的路径。在 Electron 宿主里（`process.execPath` 指向 Electron 本体）跑 `ap` 时必须设，否则拒绝执行——拿 Electron 去 spawn `.mjs` 会再拉起一只 Electron |
| `AP_LANG` | 输出语言 `zh` / `en`，等价于每条命令加 `--lang en`。优先级：`--lang` > `AP_LANG` > `LC_ALL`/`LC_MESSAGES`/`LANG` > `zh` |
| `GW_URL` / `GW_TOKEN` | 覆盖节点地址与令牌（默认读 `nodes.json`，见 `ap nodes`）；不设也没有清单时是 `http://127.0.0.1:8800` |
| `DSH_NODES_FILE` | 换一份节点清单，默认 `$DSH_AGENT_HOME/nodes.json` |
| `GW_CA` / `DSH_TLS_CA` | 信哪张 CA（服务端或自签 CA 的证书）；不设时用系统信任库 |
| `GW_PIN` | 证书指纹（sha256，可带冒号/大写）。只配 pin 不配 CA 会先以 `cert_untrusted` 失败——pin 不是「跳过证书校验」的开关 |
| `GW_INSECURE` | `1` 时客户端不校验证书。仅用于临时排障 |
| `DSH_TLS_CERT` / `DSH_TLS_KEY` | 服务端证书与私钥（8800 与 8767 共用，只有 `core/tls.mjs` 读；8765 只绑回环，保持明文） |
| `DSH_TLS_REQUIRE` | `1` 时没有证书就启动失败，绝不静默退成明文 |
| `DSH_TLS_CLIENT_CA` | 设了就开双向 TLS（要求客户端出示证书） |
| `DSH_TLS_MIN_VERSION` | 最低 TLS 版本，默认 `TLSv1.2` |
| `AP_CLI_AGENTS_FILE` | 换一份外部 CLI 助手声明表，默认 `<repo>/cli-agents.json`。计划里写 `runtime: "cli:codex"` 用它 |
| `GW_TIMEOUT_MS` | 单次节点请求超时，默认 60000 |
| `DSH_AGENT_HOME` | 改数据目录（台账/产物/工作树都在它下面），默认 `<repo>/runtime` |
| `CONSOLE_HOST` / `CONSOLE_PORT` | 控制台监听地址与端口，默认 `127.0.0.1:8790` |
| `CONSOLE_ALLOW_RUN` | `0` 时控制台只读（监听非回环地址时会自动只读） |
| `CONSOLE_GW_TIMEOUT_MS` / `CONSOLE_GW_HEALTH_MS` | 控制台问节点的两次上限（毫秒）：前者是常态请求，默认 5000；后者是探活，默认 2000 |
| `ORCHESTRATOR_SUSPECT_POLICY` | 失联之后怎么办。`auto`（默认）按证据升级：节点忘了任务就重排、到预算就请节点取消、取消也要不回来记 `orphaned`；`off` 退回旧行为（只标失联、永远等），用于 A/B 或「这条计划我就是要人盯着」 |
| `ORCHESTRATOR_SUSPECT_AFTER_MS` | 多久没心跳算失联，默认 45000。只影响「什么时候开始怀疑」，不影响判定；心跳本身在节点侧，是 `DSH_HEARTBEAT_MS`（默认 10000） |
| `ORCHESTRATOR_SUSPECT_GRACE_MS` / `ORCHESTRATOR_SUSPECT_MIN_MS` | 失联后的预算：`max(开始 + timeout_s + grace_ms, 失联 + min_ms)`，默认 60000 / 300000。两个约束取较晚的那个 |
| `ORCHESTRATOR_RECLAIM_RETRY_MS` / `ORCHESTRATOR_MAX_RECLAIM` | 请节点取消的重试间隔（默认 30000）与最多试几次（默认 3）；超了记 `orphaned` —— 不知道，不冒充失败 |
| `CONSOLE_TOKEN` | 设了就要求 `?token=` 或 `X-Console-Token` |

## 一条常见的完整流程

```bash
# 1. 写计划（DSH 会话里生成 JSON 即可）
#    最小形态：plan_id + tasks[]，每个任务有 task_id / prompt / depends_on

# 2. 先校验再跑，别用真实执行来发现拼写错误
ap validate demo-pipeline

# 3. 跑；前台看着，Ctrl+C 是干净的停止
ap run demo-pipeline

# 4. 看结果：进度、时间线、关键路径
ap progress demo-pipeline
ap debug demo-pipeline

# 5. 收产物
ap pull demo-pipeline
ap artifacts demo-pipeline
```

跑一半断了就 `ap resume demo-pipeline`，已完成的任务不会重跑。

## 串进脚本 / CI

```bash
# 校验不过就不部署（退出码 2 与 1 都是非零）
ap validate && ap deploy push --check
```

```powershell
# PowerShell 5.1 没有 &&，用分步判断
node bin/ap.mjs validate; if ($LASTEXITCODE -ne 0) { exit 1 }
node bin/ap.mjs deploy push --check
```

机器可读的输出一律带 `--json`：`ap plans --json`、`ap doctor --json`、`ap version --json`、`ap progress --json`。

## 谁拥有什么（为什么 ap 不自己干活）

| 层 | 位置 | ap 与它的关系 |
| --- | --- | --- |
| 决策（L0） | `orchestrator/plans/*.json` | ap 只读，用来列计划、解析名字 |
| 控制面（L1） | `orchestrator.mjs` / `observe.mjs` / `console/` / `bin/ap.mjs` | ap 本身是 L1 的入口，动作全部委托 |
| 协议（L2） | `protocol/` | ap 只调 `validatePlan` / `parse`，不碰字段定义 |
| 执行节点（L3） | Mac `nodes/mac/agent.mjs` | ap 经 gateway 间接使用；`ap node` 是直连后门 |

所以 `ap` 出问题时，先看它把参数翻译成了什么（`ap help` 里每条都写了等价的原命令），
再去看那条原命令自己的测试。

给「另一个 agent」用的入口不是 `ap`，而是 [`docs/SDK.md`](./SDK.md) 里的 SDK 与 MCP 适配器：
它把同一批 HTTP 面（控制台的 `/api/*` + 节点的 `/tasks`）包成函数，不经过命令行。


## Python 侧：uv 跑，一条命令

协议层本来就有两套实现（`semantic.mjs` / `semantic.py`，parity 逐字节对齐）。以前 Python 那套只能在测试里被调用，
等于「实现了但用不上」。现在给了它一个入口，零依赖（只 import `json/os/re`），不需要装 Node：

```bash
uv run protocol/cli.py version
uv run protocol/cli.py check orchestrator/plans/demo-pipeline.json
uv run protocol/cli.py classify "gateway 502 bad gateway"
uv run protocol/cli.py transition running verifying
```

PEP 723 头写在 `cli.py` 顶部（`requires-python = ">=3.9"`，`dependencies = []`），所以 `uv` 会自己挑一个解释器，
不写 `pyproject.toml`、不建虚拟环境。想省掉 `uv` 也可以用系统 python：`python protocol/cli.py check <文件>`。

`npm run py -- check <文件>` 是同一件事的快捷方式。

Python 侧同样双语：`uv run protocol/cli.py --lang en help`，或 `AP_LANG=en`。优先级与 `ap` 完全一致（`--lang` > `AP_LANG` > `LC_ALL`/`LC_MESSAGES`/`LANG` > `zh`）。

```text
$ uv run protocol/cli.py check orchestrator/plans/demo-pipeline.json
ok    orchestrator/plans/demo-pipeline.json  (plan)
      （拓扑未判：环/悬空依赖请用 node bin/ap.mjs validate orchestrator/plans/demo-pipeline.json）
```

**它只做 L2。** 结构校验、归一化、错误分类、状态机都在协议层；
计划的拓扑（重复 id / 悬空依赖 / 环）是控制面 `core/plan.mjs` 判的，这里刻意不做——
同一个问题两个实现就会有两个答案，那比少一个命令贵得多。所以输出里永远带着那行「拓扑未判」。

两边的结论由 `protocol/test/python_cli.mjs` 钉住：仓库里 13 个计划、一个坏样本、一个环样本、
以及同一条错误文本的分类结果，Python 与 Node 必须给出同一个判断。


## 语言

`ap` 的输出是双语的，同一条命令切语言，不用装第二份。

```bash
ap --lang en doctor        # 一次性：这条命令说英文
AP_LANG=en ap plans        # 整个 shell 会话说英文
ap --lang zh help          # 显式说回中文
```

优先级：`--lang <zh|en>` / `--lang=<zh|en>` > `AP_LANG` > `LC_ALL` / `LC_MESSAGES` / `LANG` > 默认 `zh`。

`ap` 会把最终选定的语言写回 `AP_LANG`，所以委托出去的子进程（编排器、`observe.mjs`、控制台、节点客户端）自动同语言——不用每个脚本再解析一遍 `--lang`。

实现只有一处：`core/i18n.mjs`。文案是 `t('未跑', 'not run')` 这样**双写在调用点**的，不做 keyed catalog：漏一边是语法错误，编译期就挡住；keyed 表漏一条则会在运行时静默回退中文或把 key 打给用户。

两条边界：

- **服务器返回的数据不翻**：计划名、任务 id、编排器错误原文，原样透传——翻译它们等于伪造证据。
- **`agents.json` 里的规则正则是数据不翻**（`^(?:review|audit|审查|评审)`），英文模式下只把非 ASCII 显示成 `\uXXXX`，源码不变。

Web 控制台有自己那颗开关（顶栏 `EN` / `中`），状态存在浏览器 `localStorage`；服务端返回的数据同样不翻。

文档是两份文件而不是开关：`README.md` / `ARCHITECTURE.md` / `docs/*.md` 与同名 `.en.md` 成对，第一行互链。
## 排障

**`ap: 当前进程是 Electron，需要设置 AP_NODE`**

说明你是在 DSH / Electron 里跑 `ap`，而不是在终端里。找到真正的 node：

```powershell
# 本机 DSH 自带运行时的位置（版本号会变）
Get-ChildItem "$env:USERPROFILE\.dsh\dsh-runtimes\*\dependencies\node\bin\node.exe"
```

```powershell
$env:AP_NODE = "C:\Users\<你>\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"
ap plans
```

**控制台端口被占用**

`ap doctor` 会指出来。换个端口：`ap console --port 8791`。
注意 8790 上可能跑着别的东西——本文档第一版就在这上面浪费过时间，请求返回的是 `not found` 而不是控制台。

**节点不可达但计划里全是 `local_*`**

照常跑。`ap doctor` 把它标成提醒而不是失败，就是这个原因。

**计划校验报 `unknown field: id`**

计划里每个任务用 `task_id`，不要写 `id`——schema 是 `additionalProperties: false`。
内部台账按 id 索引，那是 `core/plan.mjs` 自己补的，不用你写。

**`ap deploy push` 说「没有 ssh 配置」**

清单里没有 ssh 块。补上，或者显式加 `--http`。

**`ap deploy push --ssh` 报 Permission denied**

Mac 上没装你的公钥。`ssh-copy-id -i ~/.ssh/id_ed25519.pub you@<host>`，或手动追加进
`~/.ssh/authorized_keys`（`chmod 700 ~/.ssh`、`chmod 600 ~/.ssh/authorized_keys`）。

**往 GitHub 推代码时报 `could not read Username for 'https://github.com'`**

这跟 `ap deploy push` 无关（那条不走 git）。git 的 HTTPS 通道需要凭据，无 tty 环境（比如 agent 会话）里
`credential.helper=manager` 会直接失败，用 GitHub 的 token 走一次 header 认证即可，详见部署文档。
