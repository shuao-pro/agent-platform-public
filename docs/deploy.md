# 部署手册
中文 | [English](./deploy.en.md)

两台机器、两个常驻服务：控制面在 Windows（无常驻进程，按需启动），执行节点在 Mac mini（launchd 托管）。
执行节点是**纯 Node**实现，不需要 Python、不需要编译原生模块。

## 拓扑

```
Windows                                        Mac mini
────────                                       ─────────
orchestrator.mjs ──HTTP+Bearer──▶ :8800        nodes/mac/agent.mjs
   │  （任务 API / 台账 / 事件 / 产物）          ├─▶ dsh --profile acp   (dsh_next)
   │                                            └─▶ /bin/zsh -lc        (shell)
   ├── local_shell / local_dsh                  :8767 直连执行（网线，白名单）
   └── nodes/win/llm-bridge.mjs :8899           :8765 本机执行（tailscale serve 8443 转发）
                                               nodes/mac/llm-bridge.mjs :8899（LLM 出口）

直连网线：Windows 192.168.1.2  ←→  Mac 192.168.1.3（2.5G，ICMP p50 0–1ms，exec p50 13ms）
```

控制面默认走**直连网线**（`GW_URL=http://192.168.1.3:8800`）：毫秒级、不占 tailnet。
网线断了把 `GW_URL` 换成 tailnet 侧地址即可，其余不动。

> 本文出现的 `192.168.1.1` / `192.168.1.2` 是示例地址，按你自己的网段替换。

## 从零部署（三步）

### 1. Mac：装执行节点

把仓库放到 Mac 上，然后：

```bash
git clone https://github.com/shuao-pro/agent-platform-public.git ~/src/agent-platform
cd ~/src/agent-platform        # 仓库所在位置，任意路径都可以
DSH_GATEWAY_ALLOW=192.168.1.1 ./deploy/mac/install.sh   # 放行控制面（示例地址）
```

两个令牌（网关 / 执行口）**没有默认值**：不设就现场随机生成，装完打印出来，填到 Windows 侧；再跑一次 `install.sh` 会沿用已装的 plist，不会换令牌。

离线或内网不通时，把整个仓库目录拷（`tar`/`scp`/Taildrop）到 Mac 上同样可以，脚本只要求 `deploy/`、`nodes/`、`core/`、`protocol/` 四个目录齐全。

脚本是**幂等**的，重跑即升级。它依次做：

1. **前置检查**：`node ≥ 24` 且 `import('node:sqlite')` 实际可用（脚本做能力探测而不是只看版本号——22.5~22.x 上该模块需要 `--experimental-sqlite`）；`dsh` 不在 PATH 时只警告（节点能装，但 `dsh_next` 任务会全失败）；仓库结构完整性。
2. 建 `$AGENT_HOME/{state,logs,workspaces,artifacts}`，默认 `~/AgentPlatform`。
3. **装代码**：`rm -rf $AGENT_HOME/app` 后把 `core/` `nodes/` `protocol/` `package.json` 拷进 `app/`。
   `app/` 是安装包，`state/` 是数据——升级只换 `app/`，台账和日志不动。
4. **全量 `node --check`** + 协议层自检（真的 import 一次 `semantic.mjs` 并 parse 一条 task）。
5. 用 `sed` 渲染 `deploy/plists/local.dsh.{agent,llmbridge}.plist` 到 `~/Library/LaunchAgents/`，逐个 `plutil -lint`。
6. **传输加密**：默认 `DSH_TLS=1`，缺证书就调 `deploy/certs.mjs` 生成 CA + 叶子证书到 `$AGENT_HOME/certs`，把 `DSH_TLS_CERT` / `DSH_TLS_KEY` / `DSH_TLS_REQUIRE=1` 写进 plist（8800 与 8767 共用这一份；8765 只绑 127.0.0.1，本机环回保持明文）。
7. `bootout` 掉旧的四个 Python 服务（`gateway` / `wirecmd` / `cmdserver`，如果存在）并删其 plist，然后 `bootstrap` 两个新服务。
8. 四项健康检查（装了 TLS 就带 `--cacert` 探 https）+ 打印 `INSTALL_OK`，最后打印一段可直接贴进控制面 `nodes.json` 的片段。

可覆盖的环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `REPO` | 脚本自身往上三级 | 仓库位置，自动推导 |
| `DSH_AGENT_HOME` | `~/AgentPlatform` | 节点根目录（`app/`、`state/`、`logs/` 都在这下面） |
| `DSH_GATEWAY_TOKEN` | 无（首次安装时随机生成） | 8800 API 的 `X-DSH-Token` |
| `DSH_BRIDGE_TOKEN` | 无（首次安装时随机生成） | 8767 / 8765 执行口的 Bearer |
| `DSH_NODE_ID` | `hostname -s` 小写 | 事件 id 前缀（`<node_id>#<seq>`） |
| `DSH_GATEWAY_ALLOW` | 已装 plist 的现值，否则 `127.0.0.1,::1` | 8800 的 IP 白名单。跨机必须显式传，漏了会拿到 403 `peer_not_allowed`；重跑 `install.sh` 会沿用已装的值，不会悄悄收回本机 |
| `DSH_WIRE_ALLOW` | 同 `DSH_GATEWAY_ALLOW` | 8767 的 IP 白名单 |
| `DSH_TLS` | `1` | 设 `0` 显式退回明文 HTTP（会打警告）。默认在缺证书时调 `deploy/certs.mjs` 生成 |
| `DSH_TLS_SAN` | 本机域名与地址 | 额外 SAN（逗号分隔）；走 tailnet 时把 tailnet 域名加进去 |
| `DSH_LEASE_TTL_S` | 协议层 60 | 单次执行租约有效期；只在排障时调小 |
| `DSH_HEARTBEAT_MS` | 协议层 10000 | 节点续租间隔 |
| `DSH_SUSPECT_AFTER_MS` | 协议层 45000 | 节点侧 `/list_workers` 的 alive 阈值（须与控制面判据同值） |
| `ORCHESTRATOR_SUSPECT_AFTER_MS` | 协议层 45000 | 控制面判失联的阈值；排障时调小可快速复现 `suspect` |
| `ORCHESTRATOR_SAFETY_POLL_MS` | 10000 | 事件流兜底全量核对间隔 |
| `ORCHESTRATOR_EVENTS` | `on` | 设 `off` 强制轮询（排障/A-B） |
| `DSH_WORKTREE_HOME` | `<DSH_AGENT_HOME>/worktrees` | 隔离工作树的父目录。故意不在仓库内，否则每个任务目录都会出现在用户的 `git status` 里 |

两个令牌**没有默认值**：不传就现场用 `crypto.randomBytes(16)` 生成，写进 `$AGENT_HOME/tokens.env`（0600）并在结束时打印；重跑 `install.sh` 会沿用已装 plist 里的值，不会把你正在用的令牌换掉。

例（跨机部署，显式放行控制面）：

```bash
DSH_GATEWAY_ALLOW=192.168.1.2 DSH_AGENT_HOME=$HOME/AgentPlatform ./deploy/mac/install.sh
```

> 白名单的来源是三级：**环境变量 > 已装 plist 里的现值 > 本机回环**。`install.sh` 会把它打印出来
> （`== allow      : 100.64.0.1,127.0.0.1,::1  （沿用已装 plist）`），所以「昨天能连、今天 403」不会是重装改的。
> 默认（从没装过）只放行本机回环：这是有意的，默认配置不该替用户决定信任谁。
> 忘了传就表现为控制面拿到 403 `peer_not_allowed`——把它当成配置缺一步，不是故障。

> **必须在没有 sandbox 的 shell 里跑**：Terminal.app、SSH、launchd 托管进程都行。
> 某些 IDE 内置终端（如 WorkBuddy）带 sandbox，`launchctl bootstrap` 会报
> `Bootstrap failed: 5: Input/output error`，`install.sh` 会明确提示这一点。
>
> **不要通过节点自己的通道（8767 / 8765）运行它**：脚本会重启这两个服务，等于把承载命令的
> 进程杀掉，命令结果必然丢失。确实只能远程跑时，用 detach 方式
> （`spawn` 一个 `setsid` 子进程写日志，再轮询日志）。

### 2. Windows：写节点清单，起控制面

先让控制面知道 Mac 在哪、凭什么信它。`install.sh` 结束时会打印一段可直接粘贴的片段，写进 `$DSH_AGENT_HOME/nodes.json`（默认 `runtime/nodes.json`）：

```json
{
  "version": 1,
  "self": "mac-mini",
  "nodes": {
    "mac-mini": {
      "url": "https://mac-mini.local:8800",
      "wire": "https://mac-mini.local:8767",
      "ca": "C:/Users/<you>/AgentPlatform/certs/ca.pem",
      "token_env": "GW_TOKEN",
      "allow": ["<this-pc-ip>"]
    }
  }
}
```

`GW_TOKEN` 用节点打印的网关令牌。不写清单也能跑（默认 `http://127.0.0.1:8800`），但那意味着节点在本机——跨机的第一反应应该是「清单写了吗」，而不是「令牌又错了」。

```powershell
$env:GW_TOKEN="<网关令牌>"      # 或者把它设成用户级环境变量，别写进文件
node nodes/win/llm-bridge.mjs   # 可选，orchestrator 会自动拉起
node orchestrator/orchestrator.mjs --plan orchestrator/plans/demo-pipeline.json
```

先 `node bin/ap.mjs nodes` 看一眼：地址、令牌来源、CA 三行都对，再跑计划——错了会立刻表现为 `cert_untrusted` 或 403，而不是等任务超时。

Node ≥ 24（`node:sqlite` 免 flag 可用），仓库任意路径（所有路径从脚本自身位置推导，见 `core/paths.mjs`）。
LLM 出口 `nodes/win/llm-bridge.mjs` 监听 `127.0.0.1:8899`，从 `%USERPROFILE%\.dsh\.credentials.yaml`
读账号 token，注入 `x-dsh-auth-token` 后转发到 `api.deepseek.com`（DSH 的 baseURL 自带 `/anthropic`）。

Windows 不允许注册开机自启（HKCU Run / Startup 文件夹 / schtasks 全被策略拒），
所以 orchestrator 启动时先 TCP 探测 8899，不通就 detached 拉起 LLM 桥——冷启动 1s 内自愈。

### 3. Windows：端到端自检

```powershell
node deploy/check.mjs
```

逐项验：本机 LLM 桥 → 节点 `/health`（含 `workers>0` 与 `tls`）→ 直连通道 `/ping` →
真提交一个 shell 任务并轮询到终态 → 协议边界断言 → 双实现 parity。任一失败 `exit 1`，可直接挂 CI。
它还会单独报一行**传输是否加密**：`https` 打 PASS，明文打 INFO 并提示用 `deploy/certs.mjs`。

地址来源是 `nodes.json`（见 `ap nodes`）；`GW_URL` / `GW_TOKEN` / `WIRE_URL` / `DSH_BRIDGE_TOKEN` 只用于临时覆盖，`LOCAL_LLM_URL` 覆盖本机 LLM 桥。

## 更新（日常升级用 swap.sh，不要用 install.sh）

首次安装、改 plist、换令牌才用 `install.sh`；**日常升级用 `swap.sh`**。

```bash
# Windows 侧，一条命令（推荐）
node deploy/push-mac.mjs             # 打包 → 上传 → 解包 → 预检 → 切换 → 健康检查
node deploy/push-mac.mjs --check     # 只预检，不切换
node deploy/push-mac.mjs --no-swap   # 只送到 ~/src/agent-platform
node deploy/push-mac.mjs --ssh       # 只走 ssh（没配或连不上直接失败）
node deploy/push-mac.mjs --http      # 只走执行口

# Mac 侧直接跑
zsh deploy/mac/swap.sh               # --check / --status / --drop-prev
```

为什么不用 `install.sh` 升级：它要 `bootout` 再 `bootstrap`，会杀掉承载命令的进程组。
从节点自己的执行口（8767 / 8765 / tailscale 8443）触发时，脚本会在「== 切换服务」那一步
把自己连同服务一起干掉，节点就停在「旧服务已停、新服务没起」。这个坑踩过三次。

`swap.sh` 的六步，每一步都对应一次真实翻车：

| 步骤 | 为什么 |
| --- | --- |
| detach 到独立 session | 重启服务杀不到自己 |
| 拷到 `.swap-<ts>/app` 暂存 | 同一文件系统上 `mv` 才是原子的 |
| 语法自检 + 协议层自检 | 一个写坏的 import 不该等到服务挂掉才发现 |
| 备用端口 8900/8967/8965 起真进程 + `/health` | 语法过了不等于起得来 |
| `kickstart -k`（不用 bootout） | 保住 launchd 注册与 plist |
| 健康检查失败自动回滚 | 换坏了要能自己退回去 |

环境变量：`DSH_SWAP_PORTS`（三个备用端口，默认 `8900,8967,8965`）、`DSH_SWAP_LOG`（默认 `/tmp/dsh-swap.log`）、`REPO`、`DSH_AGENT_HOME`。

结论只有四种：`CHECK_OK`（预检过、没动服务）、`SWAP_OK`（已切换）、`SWAP_ROLLED_BACK`（已回滚，坏的一份在 `app.failed-<ts>`）、`ROLLBACK_FAILED`（要人上机）。

实测：270 KB 的包 **3.4 秒**完成打包→上传→解包→预检→切换→健康检查；预检单跑 1.4 秒。

### 部署走哪条通道（ssh 优先，执行口兜底）

代码怎么送到 Mac 上有两条路，默认 auto：

| 通道 | 走什么 | 需要什么 | 什么时候先没 |
| --- | --- | --- | --- |
| ssh | `ssh` 的 stdin/stdout 灌字节，再在节点本机跑 `curl /health` | 清单里有 `ssh` 块、Mac 的 `~/.ssh/authorized_keys` 里有你的公钥 | 只在 sshd 挂或网络断时 |
| 执行口 | 节点上的 HTTP：`/ping` → `/upload` → `/exec` | 控制面能连到 8767（或 8800 的 `/upload`） | 节点进程半死（进程在、端口不通）时先没 |

两条都通时用 ssh，因为它是**节点外**的通道：执行口本身就是节点上的一个 HTTP 服务，
节点坏得最难看的时候（服务没起来、旧版本还在跑、plist 改坏了）它恰好最不可用。

清单里加 ssh（完整字段见 [CLI 文档](./CLI.md#ap-deploy-check--push)）：

```json
"ssh": { "host": "<mac-host>", "user": "you", "key": "C:/Users/you/.ssh/id_ed25519" }
```

第一次要装公钥（装一次就够，之后 restart 不影响）：

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub you@<mac-host>
```

刻意不做的事：**auto 退回执行口时一定把原因打出来**，`--ssh` 则不许悄悄降级。
「通道换了但没人知道」比「通道换了」更难查——排查时会拿旧通道的日志解释新通道的现象。

Windows 上要挑 ssh 客户端：系统自带的 `C:\Windows\System32\OpenSSH\ssh.exe` 实测任何参数都 exit 255、零输出；
能用的是 `C:\Program Files\Git\usr\bin\ssh.exe`。`deploy/ssh.mjs` 按顺序试，判据是 `ssh -V` 真报出版本号。

另一头也有个坑：ssh 进来是 sshd 的非登录 shell，`PATH` 里通常**没有 node**（实测 `PATH=/usr/bin:/bin:/usr/sbin:/sbin`），所以 `swap.sh` / `install.sh` 里有一份 `find_node()` 自己找：`AP_NODE` → `~/.local/bin` → `/opt/homebrew/bin` → `~/.volta/bin` → nvm / fnm / asdf 的版本目录 → 最后才 `command -v node`。报错写的是「找不到 node（可用 AP_NODE 指定）」而不是「没装 node」——混在一起，人会去重装一遍。

顺带一个只在 zsh 下出现的坑：脚本里的局部变量**不能叫 `path`**。zsh 把 `path` 与 `PATH` 绑成同一个东西，健康检查函数里把 `path` 赋成 `/health` 就等于把本函数的 `PATH` 改成 `/health`，于是 `curl` 与 `sleep` 全部「找不到」，检查永远失败（bash 里同样的代码是对的）。R35 机检这一条。

### 上传是怎么过去的（POST /upload）

节点执行口新增 `POST /upload?path=<绝对路径>`，单次流式落盘，返回 `{ok,path,bytes,sha256}`。

- 之前用 base64 片段切着传：一个 270 KB 的包要传 300 多次 `/exec`，中途失败就是半包；Taildrop 又出现过「返回 0 但文件没落地」。
- 落盘走 `nodes/mac/upload.mjs`：先写 `.part` 再改名，中途失败不留半截文件。
- **白名单**：只允许写 `DSH_AGENT_HOME`、`/tmp`、`/private/tmp`、`~/src` 之下（`DSH_UPLOAD_MAX` 默认 64 MB）。
  判定用「目录 + 分隔符」比较而不是字符串前缀——否则 `~/AgentPlatform2` 会被 `~/AgentPlatform` 放行。
- 上传不提权：执行口本来就能跑任意 shell；这里限的是「写到哪」。

- **Windows 控制面**：无常驻进程，改完直接用。
- **协议层改动**：两端都要同步——Mac 侧由 `swap.sh` 拷，Windows 侧直接读仓库 `protocol/`。改完必须让 parity 仍然 32/32。

## 重跑一个计划：默认是恢复，不是重来

`orchestrator.mjs run` 会加载 `runtime/state/<plan_id>.json` 里已有进度，**已终态的任务不会重新执行**——
这是「断线恢复」的实现方式，但也意味着「改完代码再跑一遍」看到的是上次的结论。

要真重来，删掉台账或换个 state 目录：

```bash
rm runtime/state/<plan_id>.json
node orchestrator/orchestrator.mjs run plans/x.json

# 或者完全不碰已有台账
node orchestrator/orchestrator.mjs run plans/x.json --state /tmp/x
```

同名 `task_id` 在不同计划之间会复用（两个计划都有 `verify` 很正常）：节点重跑时会重置 `cwd` 等
执行参数为「本次请求的值」，不继承上一次的目录——否则新任务会跑进上一个计划留下的工作区。


## 分发形态：同一份代码，三种拿到手的方式

控制面是**零依赖**的纯 Node（`package.json` 里没有 dependencies），所以分发只是「怎么把它送到机器上」，
不涉及编译、原生模块或锁文件。三条路都指向同一份 `bin/ap.mjs`：

| 形态 | 命令 | 适合 |
| --- | --- | --- |
| 源码 / 安装脚本 | `git clone` + `./deploy/mac/install.sh` | 节点机（Mac）日常使用，当前主路径 |
| npm | `npm pack` → `npm i -g <tgz>`；或 `npm i -g <git-url>` | 只想要 `ap` 命令的人；CI 里装一次就跑 |
| uv / Python | `uv run protocol/cli.py check <计划>` | 只想校验协议、不想装 Node 的场景 |

### npm：打包与安装

```bash
npm pack                      # 产出 agent-platform-2.0.0.tgz（约 350 KB，99 个文件）
npm i -g ./agent-platform-2.0.0.tgz
ap version
```

包内容是 `package.json` 的 `files` 白名单决定的：`bin/ core/ deploy/ docs/ nodes/ orchestrator/ protocol/`，
外加 README / ARCHITECTURE / LICENSE。**`runtime/` 永远不进包**——台账、产物、工作树都在那儿，
打过一次带 `runtime/` 的包就知道为什么（几百个历史状态文件跟着发出去，收包的人会以为这是个数据仓库）。

两个坑：

1. **这是个控制面，不是通用库。** 仓库里没有任何默认令牌（令牌在安装时现场生成，或从 `nodes.json` 的
   `token_env` 读），但发到公共 npm 之前仍要想清楚「谁装它、它连哪台机器」——它一装上就会去连一个节点。
   `npm pack` / `npm i -g <路径或 tgz>` 与 `private` 无关，团队内分发照常。
2. **全局安装后数据目录在 `node_modules` 里**：台账会跟着包一起被删。装完先设
   `DSH_AGENT_HOME`（例如 `~/.agent-platform`）；`ap doctor` 在检测到这种情况时会打 `!` 提醒。

```bash
export DSH_AGENT_HOME=$HOME/.agent-platform   # Windows: $env:DSH_AGENT_HOME="$env:USERPROFILE\.agent-platform"
```

### uv：只想校验协议

`protocol/cli.py` 带 PEP 723 头、零依赖，`uv run` 会自己挑解释器：

```bash
uv run protocol/cli.py check orchestrator/plans/demo-pipeline.json
uv run protocol/cli.py classify "gateway 502 bad gateway"
```

它只做协议层（L2）校验，不做拓扑判定——环和悬空依赖是控制面的事，用 `ap validate`。
细节见 [CLI.md](CLI.md#python-侧uv-跑一条命令)。

### 为什么不「用 Python 重写一遍控制面」

因为没必要，代价也不在「多写一份」：

- 协议层**已经**是双实现（`semantic.mjs` 257 行 / `semantic.py` 259 行），parity 逐字节对齐，这就是跨语言可行性的证据；
- 控制面真正难的部分是状态机与并发语义（验收态、租约三分法、worktree 隔离），换语言不会让它变简单，只会让两份实现开始分叉；
- 而这份代码**没有**语言相关的功能让步：`node:sqlite` 把下限锁在 Node ≥24，是唯一真实的版本成本，不是功能缺失。

真要换，正确顺序是：先让协议层双实现继续收敛（已有 parity），再让执行节点可替换（L3 已经是 HTTP 契约），
最后才是控制面。倒着来会得到两套都不完整的东西。

## 卸载 / 回滚

```bash
./deploy/mac/uninstall.sh     # 停两个服务 + 删 plist + 删 app/，保留 state/ 与 logs/
rm -rf ~/AgentPlatform        # 连数据一起删
```

## 节点内部结构

```
~/AgentPlatform/
  app/        安装包：core/ · nodes/ · protocol/ · deploy/profiles/ · cli-agents.json · package.json（升级时整体替换）
  state/      agent.db（node:sqlite 台账：tasks / events / artifacts）
  logs/       agent.log · agent.err.log · llmbridge.log · llmbridge.err.log
  workspaces/ 任务工作目录（计划的 cwd）
  artifacts/  产物落地目录
```

两个 launchd 服务（`~/Library/LaunchAgents/local.dsh.*.plist`，统一 `RunAtLoad`+`KeepAlive`+
`ThrottleInterval=10`，配置全走 plist 的 `EnvironmentVariables`，源码里没有硬编码路径与端口）：

| Label | 入口 | 端口 | 用途 |
| --- | --- | --- | --- |
| `local.dsh.agent` | `app/nodes/mac/agent.mjs` | 8800 / 8767 / 8765 | 任务 API + 台账 + 产物 + 直连执行 + 本机执行（一个进程三个监听口） |
| `local.dsh.llmbridge` | `app/nodes/mac/llm-bridge.mjs` | 8899 | LLM 出口（仅 127.0.0.1） |

> v1 的四个 Python 服务（gateway / wirecmd / cmdserver / llmbridge）已合并成 `agent.mjs` 一个进程：
> 三个监听口共享同一个台账、同一组 worker，取消与恢复不再需要跨进程协调。`install.sh` 会自动清理旧 plist。

`app/` 里有两样东西容易被忽略：`deploy/profiles/`（只读评审那类权限叠层）与 `cli-agents.json`
（外部 CLI 助手的声明表）。前者漏拷的表现是 `422 agent_patch_missing`，后者漏拷的表现是计划里写
`runtime: "cli:codex"` 被节点回 `unknown runtime`——两种都是「控制面明明有，节点说没有」。
另外 CLI 助手要**在跑它的那台机器上装好**：默认在本机跑，写了 `affinity: "mac"` 就得在 Mac 上装
codex / claude，并在 plist 的 `EnvironmentVariables` 里给它需要的变量（如 codex 的 `FREELLMAPI_API_KEY`）。

## 直连网线

两端给固定地址即可：Windows 静态 `192.168.1.2/24`，Mac 侧由 DHCP 或静态拿 `192.168.1.3/24`。
项目不依赖它做业务逻辑，只是把控制面到节点的路径压到一跳：实测 ICMP p50 0ms、TCP 握手 p50 2ms、
`/exec` p50 13ms，比 Tailscale DERP 中转（800ms+）快两个数量级。

**注意别让这条线抢默认路由**——若给它下发 router/DNS，Mac 的默认网关会指向没有出口的 88.1，
Tailscale 直接掉线（实测过：curl 21s 超时、peer online=false）。

## 传输加密（TLS）

对外两个口（8800 任务 API、8767 直连执行）都能走 HTTPS，一份证书两处共用。
8765 本机执行口**故意保持明文**：它只绑 `127.0.0.1`，跨机流量由 `tailscale serve` 在前面终结 TLS，
再以明文转发进来——本机环回不是网线，给它套一层证书只会让 tailscale 配置更脆。

```bash
node deploy/certs.mjs                      # CA + 叶子证书 → $DSH_AGENT_HOME/certs
node deploy/certs.mjs --check              # 读回 subject / SAN / 有效期 / sha256
node deploy/certs.mjs --san DNS:mac.tailnet.ts.net   # 追加 SAN
```

节点侧（`install.sh` 默认已经做了）：

```bash
export DSH_TLS_CERT=$HOME/AgentPlatform/certs/node.pem
export DSH_TLS_KEY=$HOME/AgentPlatform/certs/node-key.pem
export DSH_TLS_REQUIRE=1        # 没有证书就起不来，绝不静默退成明文
```

控制面侧把 CA 告诉客户端，三种写法任选：

| 方式 | 写法 | 什么时候用 |
| --- | --- | --- |
| 信整张 CA | `GW_CA=certs/ca.pem` 或 `nodes.json` 的 `ca` | 节点会换证书、或一台控制面连多台节点 |
| 只钉指纹 | `pin` / `GW_PIN`（sha256） | 不想分发 CA 文件，且能接受证书轮换时手动改一行 |
| 双向 TLS | 服务端 `DSH_TLS_CLIENT_CA=<ca>`，客户端 `GW_CLIENT_CERT`/`GW_CLIENT_KEY` | 不只是「加密」，还要「只允许带证书的机器来」 |

五个反直觉的地方，先说清楚：

- **pin 不是「跳过证书校验」。** 只配 pin 不配 CA 时，连接会在信任阶段就失败（`cert_untrusted`），
  根本走不到比指纹那一步。要么给 CA，要么显式 `GW_INSECURE=1`（仅排障）。
- **证书 SAN 要写你实际用的那个名字。** 用 IP 连就必须有 IP SAN，用域名连就有 DNS SAN。
  `deploy/certs.mjs` 默认收集了本机域名与所有非回环 IPv4，换网络后重跑一次即可。
- **`DSH_TLS_REQUIRE=1` 而证书读不到 = 启动失败。** 这是刻意的：半开的 TLS 比明说没开更危险。
- **重生成证书会换 pin。** `deploy/certs.mjs --force` 连 CA 一起重写，控制面那行 `pin` 必须跟着改（`ap nodes` 会显示旧值，连接报 `cert_pin_mismatch`）。只想要新名字（比如加了 tailnet 域名）就重跑 `install.sh` 时给 `DSH_TLS_SAN`，它只在缺证书时才生成。
- **钉指纹就不复用 TLS 会话。** 会话恢复复用的是 ticket，新 socket 上没有完整握手，`getPeerCertificate()` 会是空的。单连接一直复用同一个 socket，看不出来；一开 `max_concurrency>1` 就整片 `cert_missing`。所以带 pin 的连接走 `core/tls.mjs` 的 `pinnedAgent()`（`maxCachedSessions: 0`），代价是每次新连接多一次完整握手。

排障：`ap nodes` 看控制面认为该信谁；`curl --cacert <ca> https://<host>:8800/health` 看节点自述的
`tls` 段（`enabled` / `min_version` / `subject` / `san` / `sha256`）。

## Tailscale 服务（可选）

```bash
tailscale serve status
# https://<host>:8443  → 127.0.0.1:8765   （本机执行口，走 TLS + tailnet 身份）
```

## 健康检查

```powershell
node deploy/check.mjs                                                            # 全链路
curl.exe -s -H "X-DSH-Token: <token>" http://192.168.1.3:8800/health            # 仅节点
curl.exe -s -H "X-DSH-Token: <token>" http://192.168.1.3:8800/protocol          # 协议层是否加载
node orchestrator/cli.mjs health                                                 # 同上，走客户端
```

## 验收基线

改动前后都应保持：

```powershell
node orchestrator/selfcheck.mjs         # 9/9 plans match expectation
node orchestrator/test/verifying.mjs    # 8 assertions hold（验收态回归）
node nodes/mac/test/lease.mjs           # 10 assertions hold（租约与注册表）
node orchestrator/test/lease.mjs        # 27 assertions hold（失联判定三分法 + 升级阶梯）
node orchestrator/test/lease-e2e.mjs    # 6 assertions hold（端到端：只提交一次）
node orchestrator/test/suspect-policy-e2e.mjs # 14 assertions hold（失联四场景：忘了/没到预算/取消不了/早已结束）
node core/test/cli-agents.mjs           # 19/19 assertions passed（声明表校验、占位符、输出解析、超时）
node orchestrator/test/cli-agents-e2e.mjs # 6 assertions hold（cli:<name> 真跑一遍，含未声明与失败）
node core/test/sse.mjs                  # 11 assertions hold（事件帧）
node nodes/mac/test/events.mjs          # 7 assertions hold（写库与推送一致）
node orchestrator/test/events-connect.mjs # 5 assertions hold（去重/重连/降级）
node core/test/worktree.mjs             # 14 assertions hold（真 git：幂等/子目录/dirty 基准）
node orchestrator/test/worktree-e2e.mjs # 7 assertions hold（两任务同写一个文件互不覆盖）
node orchestrator/validate-plans.mjs    # 13/13 valid + 1/1 负样本被拒
node bin/test/start.mjs               # 12 assertions hold（一键启动：换端口 / 就绪 / 信号）
node sdk/test/sdk.mjs                  # 13 assertions hold（SDK：真跑一次计划、错误形状、产物）
node sdk/test/mcp.mjs                  # 10 assertions hold（MCP：stdout 只有帧、工具是投影）
node protocol/check-boundaries.mjs      # 492 assertions hold / 0 violation
node protocol/test/parity.mjs           # 32/32 identical across JS and Python
node deploy/check.mjs                   # 8/8 PASS
```

## 故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Bootstrap failed: 5` | 当前 shell 带 sandbox（IDE 内置终端） | 换 Terminal.app，或让 launchd 自己拉起 |
| `install.sh` 报 node 版本不足 | 需要 `node:sqlite` 免 flag 可用（Node ≥ 24） | `brew install node` 或 `nvm install 24`，再重跑 |
| `install.sh` 跑到一半连接断掉 | 脚本重启了承载命令的服务 | 用 detach 方式运行，或直接在 Mac 本机执行 |
| 任务 60s 后 `acp timeout: initialize` | DSH 入口被解析成相对路径（最小环境下 `APPDATA` 为 null） | 已在 `core/acp.mjs#resolveDshEntry()` 加候选探测与 `exit` 早退检测；换机时确认 `DSH_ENTRY` |
| 控制面日志里 `events: 0 received` | 事件流没连上（403 白名单 / 端口不通），自动退化为轮询 | 只影响速度不影响正确性；要恢复事件流就把控制面出口 IP 加进节点的 `DSH_GATEWAY_ALLOW` |
| `GET /events` 返回 `403 peer_not_allowed` | 节点 API 的 IP 白名单不含来源地址（默认只有网线 192.168.1.2 与 127.0.0.1） | 把来源 IP 加进 plist 的 `DSH_GATEWAY_ALLOW` 后重启 `local.dsh.agent` |
| 任务一直停在 `verifying` | 控制面没回写判定（进程被杀、网络断），或手工提交时没调 `/resolve_verification` | 节点**不会**自己重跑它（重跑会重复副作用）；重启控制面会重新 adopt 该 task_id 并补判定，或手工 `POST /resolve_verification {task_id, verdict:"failed", reason}` |
| 提交任务 422 `protocol_violation` | 请求体不符合 `protocol/schemas` | 按返回的 `path + message` 改字段名 |
| 提交任务 400 `prompt_required` | 客户端没发 `Content-Length`，body 走 chunked 被节点忽略 | 显式设 `Content-Length`（`core/http.mjs` 的 `fetchJson` 已处理） |
| 同 task_id 重复提交返回 `already_terminal` | 终态任务再提交（非 rerun） | 要重跑请带 `rerun:true`，节点会 `attempt+1` |
| `/submit_task` 的 attempt 与预期不符 | 节点代码过旧（硬编码 attempt） | 重跑 `install.sh` 同步 `app/` |
| 产物为空 | 文件的 mtime 在采集窗口外 | 产物按 `started` 之后的 mtime 采集，必须任务结束前落盘 |
| 8800 返回 403 `peer_not_allowed` | 来源 IP 不在 `DSH_GATEWAY_ALLOW` | 把控制面 IP 加进白名单后重启服务 |
| 编排日志刷 `suspect <task> — suspect(unreachable)` | 控制面 45s 没联系上节点（服务停了 / 网线断了 / 白名单变了） | **不要手动重提交**：控制面会继续 `adopt` 同一 `task_id`，恢复后自动回到 `recovered`。先查节点 `/health` 与 8767 `/ping` |
| 节点可达但报 `suspect(lease_stalled)` | 节点进程活着，但任务心跳停了（runtime 卡死 / 刚重启还没打心跳） | 看 `get_logs` 的最后一条事件与 `ps` 里的 runtime 子进程；重启节点会让 `recoverOnBoot` 重排该任务 |
| 任务失败，错误以 `worktree_unavailable` 开头 | `isolate: true` 但 `cwd` 不是 git 仓库，或同名目录已存在却没被 git 登记 | 确认 `cwd` 指向仓库（子目录也行，会自动按前缀换算），或删掉那个未登记的目录 |
| 任务跑完但产物里有别人的文件 | `isolate` 没传（或传了字符串 `"true"` 被 schema 拒） | 协议里它是 boolean；`observe progress` 的行尾应有 `wt:dsh/<task-id>` |
| 改了代码重跑计划，看到的还是上次的结论 | `run` 会加载 `runtime/state/<plan_id>.json`（断线恢复就是这个机制） | 删掉该文件或用 `--state /tmp/x` 换个目录 |
| 同名任务跑进别人的工作区（`test -f` 明明文件在却 exit=1） | 旧版节点重跑时继承了上一次执行的 `cwd`；两个计划都有 `verify` 这种 id 时会串 | 已修（`doc.cwd || WORKSPACE_DIR`）；升级节点即可，`nodes/mac/test/rerun.mjs` 钉住这条 |
| `POST /upload` 返回 403 `path_not_allowed` | 目标路径不在 `DSH_AGENT_HOME`、`/tmp`、`~/src` 之下 | 换成白名单内的路径；判定是「目录 + 分隔符」，不认字符串前缀 |
| `POST /upload` 返回 413 `file_too_large` | 超过 `DSH_UPLOAD_MAX`（默认 64 MB） | 调大 plist 里的环境变量，或分包 |
| `push-mac.mjs` 报 `tar: Cannot connect to D: resolve failed` | PATH 里的 `tar` 是 MSYS 版，把 `D:\` 当远程主机 | 已修（自动用 `%SystemRoot%\System32\tar.exe`）；手敲时用绝对路径调系统 tar |
| `swap.sh` 打出 `SWAP_ROLLED_BACK` | 新代码没通过 8800/8767/8765/8899 健康检查 | 坏的那份在 `app.failed-<ts>`，看 `logs/*.err.log`；旧版本已自动恢复 |
| `/list_workers` 的 `count` 大于实际服务数 | 每次重启都是新 `worker_id`（pid 会复用，不能当身份），表里保留历史行是有意的 | 看 `alive` 字段：只有 `alive:true` 的行才是当前活着的；超 7 天的行会在启动时 `pruneWorkers()` 清掉 |
