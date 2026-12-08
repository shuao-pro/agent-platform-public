#!/bin/zsh
# ---------------------------------------------------------------------------
# 安装 / 更新执行节点（幂等，可反复执行）
#
#   ./deploy/mac/install.sh
#   DSH_GATEWAY_TOKEN=xxx DSH_BRIDGE_TOKEN=yyy ./deploy/mac/install.sh
#
# 做的事：拷代码 → 语法自检 → 协议层自检 → 渲染 plist → 重启两个 launchd
#         服务（agent + llmbridge）→ 逐个健康检查。
#
# 注意：必须在**未被沙箱**的 shell 里跑（Terminal.app / SSH / 由 launchd 托管
#       的进程）。在 WorkBuddy 等 IDE 内置终端里 launchctl 会报
#       Bootstrap failed: 5，install.sh 会明确报出这一点。
# ---------------------------------------------------------------------------
set -euo pipefail

SELF=${0:A}
REPO=${REPO:-${SELF:h:h:h}}
AGENT_HOME=${DSH_AGENT_HOME:-$HOME/AgentPlatform}
# 令牌没有默认值：没给就现场生成（仓库里不留凭据），装完打印出来，填到 Windows 侧。
GW_TOKEN=${DSH_GATEWAY_TOKEN:-}
BRIDGE_TOKEN=${DSH_BRIDGE_TOKEN:-}
GW_GENERATED=0
BR_GENERATED=0
NODE_ID=${DSH_NODE_ID:-$(hostname -s | tr 'A-Z' 'a-z')}
# 默认只放行本机；跨机时用 DSH_GATEWAY_ALLOW=<控制面IP> 显式放行。
GATEWAY_ALLOW=${DSH_GATEWAY_ALLOW:-127.0.0.1,::1}
WIRE_ALLOW=${DSH_WIRE_ALLOW:-127.0.0.1,::1}
LA=$HOME/Library/LaunchAgents
U=$(id -u)

say() { print -r -- "== $*"; }
die() { print -u2 "!! $*"; exit 1; }

# ---- 0a. 远程调用时先把自己放进独立 session --------------------------------
# 通过节点自己的通道（8767 / 8765 / tailscale 8443）执行本脚本时，bootout 掉承载
# 命令的那个服务会连带杀掉本脚本所在的进程组，安装会停在「切换服务」这一步。
# 加 --detach（或直接跑 deploy/mac/upgrade.sh）让 node 以独立 session 重新拉起自己。
if [[ "${1:-}" == "--detach" && -z "${DSH_INSTALL_DETACHED:-}" ]]; then
  DSH_INSTALL_LOG=${DSH_INSTALL_LOG:-/tmp/dsh-install.log}
  : > "$DSH_INSTALL_LOG"
  DSH_INSTALL_DETACHED=1 "$(command -v node)" -e '
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const log = process.env.DSH_INSTALL_LOG || "/tmp/dsh-install.log";
    const out = fs.openSync(log, "a");
    const c = spawn("/bin/zsh", [process.argv[1]], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, DSH_INSTALL_DETACHED: "1" },
    });
    c.unref();
    console.log(c.pid);
  ' "$SELF" || { print -u2 "无法 detach 启动（需要 node）"; exit 1; }
  print -r -- "已在独立 session 启动，日志：$DSH_INSTALL_LOG"
  print -r -- "跟进：tail -f $DSH_INSTALL_LOG   （结束会写 INSTALL_OK 或 !! 错误）"
  exit 0
fi

say "repo       : $REPO"
say "agent home : $AGENT_HOME"
say "node id    : $NODE_ID"

# ---- 0. 前置检查 -----------------------------------------------------------
[[ -d $REPO/core && -d $REPO/nodes/mac && -d $REPO/protocol ]] \
  || die "REPO 看起来不对：$REPO 里没有 core/ nodes/ protocol/"

NODE_BIN=$(command -v node || true)
[[ -n $NODE_BIN ]] || die "找不到 node。节点是纯 Node 实现，需要 Node >= 24：
  brew install node          # 或 nvm install 22
  # 装完确认：node -v"
say "node       : $NODE_BIN ($($NODE_BIN -v))"
$NODE_BIN -e 'import("node:sqlite").then(()=>process.exit(0)).catch(()=>process.exit(1))' \
  || die "当前 node 没有内置 node:sqlite（需要 >= 24；22.x 要 --experimental-sqlite。当前 $($NODE_BIN -v)）"

gen() { $NODE_BIN -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))'; }
if [[ -z $GW_TOKEN ]]; then GW_TOKEN=$(gen); GW_GENERATED=1; fi
if [[ -z $BRIDGE_TOKEN ]]; then BRIDGE_TOKEN=$(gen); BR_GENERATED=1; fi

command -v dsh >/dev/null || print -u2 "警告：找不到 dsh，dsh_next 运行时任务会全部失败（shell 任务不受影响）"

# ---- 1. 目录 --------------------------------------------------------------
mkdir -p $AGENT_HOME/{state,logs,workspaces,artifacts} $LA

# ---- 2. 代码与协议层（app/ 是安装包，state/ 是数据，升级只换 app/）---------
say "安装代码到 $AGENT_HOME/app"
rm -rf $AGENT_HOME/app
mkdir -p $AGENT_HOME/app
cp -R $REPO/core $REPO/nodes $REPO/protocol $AGENT_HOME/app/
cp $REPO/package.json $AGENT_HOME/app/package.json
# 助手权限叠层跟着代码装（见 swap.sh 同一处注释）
if [ -d "$REPO/deploy/profiles" ]; then
  mkdir -p "$AGENT_HOME/app/deploy"
  cp -R "$REPO/deploy/profiles" "$AGENT_HOME/app/deploy/profiles"
fi
find $AGENT_HOME/app -name '*.mjs' -exec chmod 644 {} \;

# ---- 3. 语法自检 ----------------------------------------------------------
say "语法自检"
bad=0
while IFS= read -r f; do
  $NODE_BIN --check "$f" || { print -u2 "语法错误: $f"; bad=1; }
done < <(find $AGENT_HOME/app -name '*.mjs' -type f)
(( bad == 0 )) || die "语法自检未通过"

say "协议层自检"
$NODE_BIN --input-type=module -e "
import('$AGENT_HOME/app/protocol/semantic.mjs').then((m) => {
  const r = m.parse('task', { task_id: 't1', prompt: 'hi', runtime: 'shell' }, true);
  if (!r.ok) { console.error(JSON.stringify(r.errors)); process.exit(1); }
  console.log('protocol', m.PROTOCOL_VERSION, 'ok');
}).catch((e) => { console.error(String(e)); process.exit(1); });
" || die "协议层加载失败"

# ---- 4. 渲染 plist（两个服务：agent + llmbridge）---------------------------
say "渲染 launchd plist"
render() {
  sed -e "s#__AGENT_HOME__#$AGENT_HOME#g" \
      -e "s#__NODE__#$NODE_BIN#g" \
      -e "s#__GW_TOKEN__#$GW_TOKEN#g" \
      -e "s#__BRIDGE_TOKEN__#$BRIDGE_TOKEN#g" \
      -e "s#__NODE_ID__#$NODE_ID#g" \
      -e "s#__GATEWAY_ALLOW__#$GATEWAY_ALLOW#g" \
      -e "s#__WIRE_ALLOW__#$WIRE_ALLOW#g" "$1" > "$2"
}
for p in agent llmbridge; do
  render "$REPO/deploy/plists/local.dsh.$p.plist" "$LA/local.dsh.$p.plist"
  plutil -lint "$LA/local.dsh.$p.plist" >/dev/null || die "plist 非法: $p"
  print -r -- "  $p ok"
done

# ---- 5. 停掉旧服务（v1 的 4 个 Python 服务）并启动新服务 --------------------
say "切换服务"
for legacy in gateway wirecmd cmdserver; do
  launchctl bootout "gui/$U/local.dsh.$legacy" 2>/dev/null || true
  rm -f "$LA/local.dsh.$legacy.plist"
done
for p in agent llmbridge; do
  launchctl bootout "gui/$U/local.dsh.$p" 2>/dev/null || true
  sleep 0.3
  if ! launchctl bootstrap "gui/$U" "$LA/local.dsh.$p.plist" 2>/tmp/dsh-boot-$p.err; then
    print -u2 "  bootstrap $p 失败：$(cat /tmp/dsh-boot-$p.err)"
    print -u2 "  如果报 Bootstrap failed: 5，说明当前 shell 带沙箱（IDE 内置终端），换 Terminal.app 重跑。"
    exit 1
  fi
  print -r -- "  bootstrap $p ok"
  sleep 0.4
done
sleep 2

# ---- 6. 健康检查 ----------------------------------------------------------
say "健康检查"
fail=0
check() {  # check <名字> <命令...>
  local name=$1; shift
  if out=$("$@" 2>&1); then print -r -- "  PASS $name  $out"; else print -r -- "  FAIL $name  $out"; fail=1; fi
}
check "agent     /health" curl -s -m 8 -H "X-DSH-Token: $GW_TOKEN" "http://127.0.0.1:8800/health"
check "llmbridge /models" curl -s -m 10 -o /dev/null -w "%{http_code}" "http://127.0.0.1:8899/v1/models"
check "exec 8767 /ping  " curl -s -m 5 "http://127.0.0.1:8767/ping"
check "exec 8765 /ping  " curl -s -m 5 "http://127.0.0.1:8765/ping"

say "launchd 状态"
launchctl list | grep 'local.dsh' || print -r -- "  (无)"

if (( fail )); then
  print -u2 "有服务没起来，查日志： tail -50 $AGENT_HOME/logs/*.err.log"
  exit 1
fi
print -r -- ""
print -r -- "INSTALL_OK  节点已就绪；Windows 侧跑 node deploy/check.mjs 做端到端确认。"
print -r -- ""
print -r -- "把这两个令牌填到控制面（Windows）的环境变量里："
print -r -- "  GW_TOKEN=$GW_TOKEN"
print -r -- "  DSH_BRIDGE_TOKEN=$BRIDGE_TOKEN"
if (( GW_GENERATED || BR_GENERATED )); then
  print -r -- "  （本次是新生成的；再跑一次 install.sh 会沿用已装的 plist，不会换令牌）"
fi
print -r -- "当前放行的来源地址：$GATEWAY_ALLOW"
print -r -- "只放行了本机。跨机要加控制面地址：DSH_GATEWAY_ALLOW=<控制面IP> ./deploy/mac/install.sh"
