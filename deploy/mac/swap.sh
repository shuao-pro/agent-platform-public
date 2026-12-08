#!/bin/zsh
# ---------------------------------------------------------------------------
# 热切换代码：只换 app/，不动 plist，不动 state/（台账）
#
#   ./deploy/mac/swap.sh            # 预检 → 换 app/ → 重启服务 → 健康检查
#   ./deploy/mac/swap.sh --check     # 只预检，前台输出，不碰任何服务
#   ./deploy/mac/swap.sh --status    # 看上一次切换的结论
#
# 为什么需要它：install.sh 会 bootout 再 bootstrap。通过节点自己的执行口
# （8767 / 8765 / tailscale 8443）跑时，bootout 会把承载命令的进程组一起
# 杀掉，安装就停在「切换服务」那一步（踩过三次）。swap.sh 用三件事绕开：
#   1. 先 detach 到独立 session —— 重启服务杀不到自己
#   2. 先在备用端口把新代码真跑起来，健康了才动 app/
#   3. 只 kickstart（保持 launchd 注册），不用 bootout；不过健康检查就回滚
#
# 首次安装 / 改 plist / 改令牌仍然用 install.sh。
# ---------------------------------------------------------------------------
set -euo pipefail

SELF=${0:A}
REPO=${REPO:-${SELF:h:h:h}}
AGENT_HOME=${DSH_AGENT_HOME:-$HOME/AgentPlatform}
LA=$HOME/Library/LaunchAgents
U=$(id -u)
LOG=${DSH_SWAP_LOG:-/tmp/dsh-swap.log}
PORTS=${DSH_SWAP_PORTS:-8900,8967,8965}
PREV=$AGENT_HOME/app.prev
KEEP_PREV=1

say() { print -r -- "== $*"; }
die() { print -u2 "!! $*"; exit 1; }

# ---- node 定位：ssh / launchd / cron 给的 PATH 里通常没有 brew 与 nvm ----------------
# 通过执行口跑时继承的是节点自己的 PATH（含 node）；通过 ssh 跑时是 sshd 的非登录
# shell，PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，于是 command -v node 是空的。
# 这不是「没装 node」，是「没找到 node」—— 两者必须分开说，否则人会去重装一遍。
find_node() {
  local c d
  # 版本目录要 glob：zsh 匹配不到会当成错误直接退出，所以只在这台机器是 zsh 时
  # 打开 null_glob（bash 里这行根本不执行，脚本也能被 bash -n 检查）。
  if [[ -n ${ZSH_VERSION:-} ]]; then
    setopt local_options null_glob
  fi
  # .local/bin 是这台 Mac 上 node 的实际位置（v26.13.1），brew 与 nvm 都不在；
  # 这三类都试，才不会因为「换了一台机器」就找不到 node。
  for c in "${AP_NODE:-}" "$HOME/.local/bin/node" /opt/homebrew/bin/node /opt/homebrew/opt/node/bin/node "$HOME/bin/node" /usr/local/bin/node "$HOME/.volta/bin/node" /usr/bin/node; do
    if [[ -n $c && -x $c ]]; then
      print -r -- "$c"
      return 0
    fi
  done
  for d in "$HOME/.nvm/versions/node" "$HOME/.local/share/fnm/node-versions" "$HOME/.asdf/installs/nodejs"; do
    [[ -d $d ]] || continue
    for c in "$d"/*/bin/node "$d"/*/installation/bin/node; do
      if [[ -x $c ]]; then
        print -r -- "$c"
        return 0
      fi
    done
  done
  c=$(command -v node 2>/dev/null || true)
  if [[ -n $c && -x $c ]]; then
    print -r -- "$c"
    return 0
  fi
  return 1
}

CHECK_ONLY=0
STATUS_ONLY=0
for a in "$@"; do
  case $a in
    --check) CHECK_ONLY=1 ;;
    --status) STATUS_ONLY=1 ;;
    --drop-prev) KEEP_PREV=0 ;;
    -h|--help) sed -n '2,20p' "$SELF"; exit 0 ;;
    *) die "未知参数 $a（可用：--check / --status / --drop-prev）" ;;
  esac
done

if (( STATUS_ONLY )); then
  [[ -f $LOG ]] || { print -r -- "还没有切换记录（$LOG 不存在）"; exit 0; }
  print -r -- "----- $LOG（末尾 40 行）-----"
  tail -40 "$LOG"
  if grep -q 'SWAP_OK' "$LOG"; then print -r -- "结论：上次切换成功"
  elif grep -q 'SWAP_ROLLED_BACK' "$LOG"; then print -r -- "结论：上次切换失败，已回滚"
  else print -r -- "结论：上次切换没有正常收尾（中途被打断？）"; fi
  exit 0
fi

# ---- detached：换服务会杀掉承载命令的进程组，先把自己挪出去 ---------------
if (( CHECK_ONLY == 0 )) && [[ -z ${DSH_SWAP_DETACHED:-} ]]; then
  : > "$LOG"
  "$(find_node || die '找不到 node（节点是纯 Node 实现，需要 >= 24；ssh 进来时 PATH 里通常没有 nvm/brew，可用 AP_NODE 指定）')" -e '
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const log = process.env.DSH_SWAP_LOG || "/tmp/dsh-swap.log";
    const out = fs.openSync(log, "a");
    const c = spawn("/bin/zsh", [process.argv[1]], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, DSH_SWAP_DETACHED: "1" },
    });
    c.unref();
    console.log(c.pid);
  ' "$SELF" || die "detach 失败（需要 node）"
  print -r -- "已在独立 session 启动，日志：$LOG"
  print -r -- "跟进：tail -f $LOG    （收尾会写 SWAP_OK 或 SWAP_ROLLED_BACK）"
  exit 0
fi

say "swap $(date '+%F %T')"
say "repo       : $REPO"
say "agent home : $AGENT_HOME"

# ---- 0. 前置检查（任何一项不过，一个字节都不动）---------------------------
[[ -d $REPO/core && -d $REPO/nodes/mac && -d $REPO/protocol ]] \
  || die "REPO 看起来不对：$REPO 里没有 core/ nodes/ protocol/"
[[ -d $AGENT_HOME ]] || die "节点没装过（$AGENT_HOME 不存在），先跑 install.sh"
[[ -f $LA/local.dsh.agent.plist ]] || die "launchd 还没有 local.dsh.agent，先跑 install.sh"

NODE_BIN=$(find_node || true)
[[ -n $NODE_BIN ]] || die "找不到 node（节点是纯 Node 实现，需要 >= 24；ssh 进来时 PATH 里通常没有 nvm/brew，可用 AP_NODE 指定）"
say "node       : $NODE_BIN ($($NODE_BIN -v))"
$NODE_BIN -e 'import("node:sqlite").then(()=>process.exit(0)).catch(()=>process.exit(1))' \
  || die "当前 node 没有内置 node:sqlite（需要 >= 24）"

# 令牌与 TLS 参数从已装的 plist 读：升级不该改凭据，代码里也不该有凭据。
PLIST=$LA/local.dsh.agent.plist
pb() { /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$PLIST" 2>/dev/null || true; }
GW_TOKEN=${DSH_GATEWAY_TOKEN:-$(pb DSH_GATEWAY_TOKEN)}
[[ -n $GW_TOKEN ]] || die "拿不到网关令牌：设 DSH_GATEWAY_TOKEN，或先跑 install.sh"
TLS_CERT=$(pb DSH_TLS_CERT)
TLS_KEY=$(pb DSH_TLS_KEY)
TLS_REQUIRE=$(pb DSH_TLS_REQUIRE)
SCHEME=http
[[ -n $TLS_CERT ]] && SCHEME=https
probe() { if [[ -n $TLS_CERT ]]; then curl -s --cacert "$TLS_CERT" "$@"; else curl -s "$@"; fi; }
say "transport  : $SCHEME${TLS_CERT:+ (cert $TLS_CERT)}"

COMMIT="(unknown)"
if [[ -d $REPO/.git ]]; then COMMIT=$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || print -r -- "(unknown)"); fi
say "commit     : $COMMIT"

# ---- 1. 暂存：拷进 app 的兄弟目录（同一文件系统，rename 才是原子的）-------
TS=$(date +%s)
STAGE=$AGENT_HOME/.swap-$TS
STAGE_APP=$STAGE/app
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

say "暂存到 $STAGE_APP"
mkdir -p "$STAGE_APP"
cp -R "$REPO/core" "$REPO/nodes" "$REPO/protocol" "$STAGE_APP/"
cp "$REPO/package.json" "$STAGE_APP/package.json"
# CLI agent 的声明表跟着代码走：节点侧要按同一份表起 codex / claude。
# 表里写的是「怎么起进程」，不是令牌；缺了这张表，cli: 任务在节点上会被装载层拒掉。
if [[ -f $REPO/cli-agents.json ]]; then cp "$REPO/cli-agents.json" "$STAGE_APP/cli-agents.json"; fi
# 助手的权限叠层（deploy/profiles/*.yml）必须跟着代码走：控制面只传相对路径，
# 节点拿自己的仓库根去解析，文件不在这儿就是 422 agent_patch_missing。
if [[ -d $REPO/deploy/profiles ]]; then
  mkdir -p "$STAGE_APP/deploy"
  cp -R "$REPO/deploy/profiles" "$STAGE_APP/deploy/profiles"
fi
find "$STAGE_APP" -name '*.mjs' -exec chmod 644 {} \;

say "语法自检（暂存副本）"
bad=0
while IFS= read -r f; do
  "$NODE_BIN" --check "$f" || { print -u2 "语法错误: $f"; bad=1; }
done < <(find "$STAGE_APP" -name '*.mjs' -type f)
(( bad == 0 )) || die "语法自检未通过，未改动任何文件"

say "协议层自检（暂存副本）"
"$NODE_BIN" --input-type=module -e "
import('$STAGE_APP/protocol/semantic.mjs').then((m) => {
  const r = m.parse('task', { task_id: 't1', prompt: 'hi', runtime: 'shell' }, true);
  if (!r.ok) { console.error(JSON.stringify(r.errors)); process.exit(1); }
  console.log('protocol', m.PROTOCOL_VERSION, 'ok');
}).catch((e) => { console.error(String(e)); process.exit(1); });
" || die "协议层加载失败，未改动任何文件"

# ---- 2. 预检：在备用端口把新代码真跑起来 ----------------------------------
P=(${(s:,:)PORTS})
l=(${#P[@]})
(( l >= 3 )) || die "DSH_SWAP_PORTS 需要三个端口（api,wire,cmd），现在是 $PORTS"
API_P=${P[1]}; WIRE_P=${P[2]}; CMD_P=${P[3]}

PRE_HOME=$STAGE/preflight
mkdir -p "$PRE_HOME"
say "预检：备用端口 ${API_P}/${WIRE_P}/${CMD_P} 拉起一份临时节点"
DSH_AGENT_HOME="$PRE_HOME" \
DSH_GATEWAY_PORT=$API_P DSH_WIRE_PORT=$WIRE_P DSH_CMD_PORT=$CMD_P \
DSH_GATEWAY_ALLOW=127.0.0.1 DSH_WIRE_ALLOW=127.0.0.1 \
DSH_WORKTREE_HOME=$PRE_HOME/worktrees \
DSH_NODE_ID=swap-preflight \
  "$NODE_BIN" "$STAGE_APP/nodes/mac/agent.mjs" > "$STAGE/preflight.log" 2>&1 &
PRE_PID=$!
stop_pre() { kill -TERM $PRE_PID 2>/dev/null || true; wait $PRE_PID 2>/dev/null || true; }
trap 'stop_pre; cleanup' EXIT

healthy_plain() {  # healthy_plain <url> <token> <seconds>
  local url=$1 tok=$2 secs=$3 n=0
  while (( n < secs*2 )); do
    curl -sf -m 2 -H "X-DSH-Token: $tok" "$url" >/dev/null 2>&1 && return 0
    sleep 0.5
    n=$((n+1))
  done
  return 1
}

healthy() {  # healthy <path> <token> <seconds>
  # 局部变量不能叫 path：zsh 里 path 与 PATH 是绑定的同一个东西，把 path 赋成
  # "/health" 就等于把本函数的 PATH 改成 "/health" —— 于是 curl 与 sleep 都找不到，
  # 健康检查永远失败（bash 不会这样，所以本机看不出来）。见 R35。
  local p=$1 tok=$2 secs=$3 n=0
  while (( n < secs*2 )); do
    if probe -f -m 2 -H "X-DSH-Token: $tok" "$SCHEME://127.0.0.1:8800$p" >/dev/null 2>&1; then return 0; fi
    sleep 0.5
    n=$((n+1))
  done
  return 1
}

# 预检那一份是临时进程（没有 plist 里的证书），所以固定用明文回环探测。
if ! healthy_plain "http://127.0.0.1:$API_P/health" "$GW_TOKEN" 25; then
  stop_pre
  print -u2 "----- preflight.log -----"
  tail -30 "$STAGE/preflight.log" >&2 || true
  die "新代码在备用端口起不来，未改动任何文件"
fi
say "预检通过：新代码能起来、/health 正常"

if (( CHECK_ONLY )); then
  stop_pre
  print -r -- ""
  print -r -- "CHECK_OK  新代码自检通过，没有改动运行中的服务。"
  exit 0
fi

# ---- 3. 切换 app/ ---------------------------------------------------------
if [[ -d $AGENT_HOME/app ]]; then
  rm -rf "$PREV"
  mv "$AGENT_HOME/app" "$PREV"
fi
mv "$STAGE_APP" "$AGENT_HOME/app"
SWAPPED=1
say "app/ 已切换（旧版本留在 $PREV）"

# ---- 4. 重启（kickstart，不 bootout）-------------------------------------
restart_one() {  # restart_one <label>
  local lbl=$1
  if launchctl kickstart -k "gui/$U/local.dsh.$lbl" >/dev/null 2>&1; then
    print -r -- "  kickstart $lbl ok"
    return 0
  fi
  # kickstart 失败通常是这个服务还没注册过（首次装完没 bootstrap）
  [[ -f $LA/local.dsh.$lbl.plist ]] || { print -u2 "  没有 $LA/local.dsh.$lbl.plist"; return 1; }
  launchctl bootout "gui/$U/local.dsh.$lbl" >/dev/null 2>&1 || true
  sleep 0.4
  launchctl bootstrap "gui/$U" "$LA/local.dsh.$lbl.plist" >/dev/null 2>&1 \
    || { print -u2 "  bootstrap $lbl 失败（沙箱？换 Terminal.app）"; return 1; }
  print -r -- "  bootstrap $lbl ok"
  return 0
}

say "重启服务"
restart_one agent || true
restart_one llmbridge || true

# ---- 5. 健康检查 ---------------------------------------------------------
say "健康检查"
ok=1
healthy "/health" "$GW_TOKEN" 30 || { print -u2 "  FAIL agent /health"; ok=0; }
probe -sf -m 5 "$SCHEME://127.0.0.1:8767/ping" >/dev/null || { print -u2 "  FAIL exec 8767"; ok=0; }
curl -sf -m 5 "http://127.0.0.1:8765/ping" >/dev/null || { print -u2 "  FAIL exec 8765"; ok=0; }
curl -sf -m 8 -o /dev/null "http://127.0.0.1:8899/v1/models" || { print -u2 "  FAIL llmbridge 8899"; ok=0; }

# ---- 6. 失败就回滚 -------------------------------------------------------
if (( ! ok )); then
  say "回滚"
  BAD="$AGENT_HOME/app.failed-$TS"
  mv "$AGENT_HOME/app" "$BAD" 2>/dev/null || true
  if [[ -d $PREV ]]; then mv "$PREV" "$AGENT_HOME/app"; else print -u2 "!! 找不到旧版本目录，无法回滚"; fi
  restart_one agent || true
  restart_one llmbridge || true
  if healthy "/health" "$GW_TOKEN" 25; then
    print -r -- "SWAP_ROLLED_BACK  新版本没通过健康检查，已退回旧版本（坏的那份在 $BAD）"
    exit 1
  fi
  print -u2 "!! ROLLBACK_FAILED  回滚后仍不健康，看 $AGENT_HOME/logs/*.err.log"
  exit 2
fi

say "launchd 状态"
launchctl list | grep 'local.dsh' || print -r -- "  (无)"

if (( ! KEEP_PREV )); then rm -rf "$PREV"; say "已按要求删掉旧版本目录"; fi

print -r -- ""
print -r -- "SWAP_OK  commit=$COMMIT  旧版本=$PREV"
print -r -- "手动回滚：mv $AGENT_HOME/app $AGENT_HOME/app.bad-$(date +%s); mv $PREV $AGENT_HOME/app; launchctl kickstart -k gui/$U/local.dsh.agent"
