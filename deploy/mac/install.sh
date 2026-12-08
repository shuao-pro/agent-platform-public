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
NODE_ID=${DSH_NODE_ID:-$(hostname -s | tr 'A-Z' 'a-z')}
LA=$HOME/Library/LaunchAgents
U=$(id -u)
# 令牌存在数据目录里（600），不写在代码、也不写在仓库里。
# 首次安装现场生成，之后每次 install.sh 沿用；环境变量仍然可以覆盖。
TOKENS_FILE=$AGENT_HOME/tokens.env
if [[ -r $TOKENS_FILE ]]; then
  set -a
  source "$TOKENS_FILE"
  set +a
fi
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

rand_token() { "$(find_node)" -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))'; }
GW_TOKEN=${DSH_GATEWAY_TOKEN:-${GW_TOKEN:-}}
BRIDGE_TOKEN=${DSH_BRIDGE_TOKEN:-${BRIDGE_TOKEN:-}}
[[ -n $GW_TOKEN ]] || GW_TOKEN=$(rand_token)
[[ -n $BRIDGE_TOKEN ]] || BRIDGE_TOKEN=$(rand_token)
# ---- 放行名单：环境变量 > 已装 plist 里的现值 > 本机回环 ------------------
# 为什么读回 plist：重跑 install.sh 不该悄悄把放行范围收回成 127.0.0.1
# —— 那会表现成「昨天还能连、今天突然 403」，而人不会想到是重装改的。
# 反过来也不该无提示地放宽：只有环境变量显式给值才改，且会把来源打出来。
prev_env() {  # prev_env <键> [plist]
  local key=$1 file=${2:-$LA/local.dsh.agent.plist}
  [[ -f $file ]] || return 0
  plutil -extract "EnvironmentVariables.$key" raw -o - "$file" 2>/dev/null || true
}
GATEWAY_ALLOW=${DSH_GATEWAY_ALLOW:-$(prev_env DSH_GATEWAY_ALLOW)}
GATEWAY_ALLOW=${GATEWAY_ALLOW:-127.0.0.1,::1}
WIRE_ALLOW=${DSH_WIRE_ALLOW:-$(prev_env DSH_WIRE_ALLOW)}
WIRE_ALLOW=${WIRE_ALLOW:-127.0.0.1,::1}
if [[ -n ${DSH_GATEWAY_ALLOW:-} ]]; then
  ALLOW_FROM="环境变量"
elif [[ -f $LA/local.dsh.agent.plist ]] && [[ -n $(prev_env DSH_GATEWAY_ALLOW) ]]; then
  ALLOW_FROM="沿用已装 plist"
else
  ALLOW_FROM="默认（只本机）"
fi

say() { print -r -- "== $*"; }
die() { print -u2 "!! $*"; exit 1; }

# ---- 0a. 远程调用时先把自己放进独立 session --------------------------------
# 通过节点自己的通道（8767 / 8765 / tailscale 8443）执行本脚本时，bootout 掉承载
# 命令的那个服务会连带杀掉本脚本所在的进程组，安装会停在「切换服务」这一步。
# 加 --detach（或直接跑 deploy/mac/upgrade.sh）让 node 以独立 session 重新拉起自己。
if [[ "${1:-}" == "--detach" && -z "${DSH_INSTALL_DETACHED:-}" ]]; then
  DSH_INSTALL_LOG=${DSH_INSTALL_LOG:-/tmp/dsh-install.log}
  : > "$DSH_INSTALL_LOG"
  DSH_INSTALL_DETACHED=1 "$(find_node || die '找不到 node（节点是纯 Node 实现，需要 >= 24；ssh 进来时 PATH 里通常没有 nvm/brew，可用 AP_NODE 指定）')" -e '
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
say "allow      : $GATEWAY_ALLOW  （$ALLOW_FROM）"

# ---- 0. 前置检查 -----------------------------------------------------------
[[ -d $REPO/core && -d $REPO/nodes/mac && -d $REPO/protocol ]] \
  || die "REPO 看起来不对：$REPO 里没有 core/ nodes/ protocol/"

NODE_BIN=$(find_node || true)
[[ -n $NODE_BIN ]] || die "找不到 node。节点是纯 Node 实现，需要 Node >= 24（ssh 进来时 PATH 里通常没有 nvm/brew，可用 AP_NODE 指定）：
  brew install node          # 或 nvm install 22
  # 装完确认：node -v"
say "node       : $NODE_BIN ($($NODE_BIN -v))"
$NODE_BIN -e 'import("node:sqlite").then(()=>process.exit(0)).catch(()=>process.exit(1))' \
  || die "当前 node 没有内置 node:sqlite（需要 >= 24；22.x 要 --experimental-sqlite。当前 $($NODE_BIN -v)）"

command -v dsh >/dev/null || print -u2 "警告：找不到 dsh，dsh_next 运行时任务会全部失败（shell 任务不受影响）"

# ---- 1. 目录 --------------------------------------------------------------
mkdir -p $AGENT_HOME/{state,logs,workspaces,artifacts} $LA
umask 077
printf 'GW_TOKEN=%s\nBRIDGE_TOKEN=%s\n' "$GW_TOKEN" "$BRIDGE_TOKEN" > "$TOKENS_FILE"
umask 022
say "令牌       : 已写入 $TOKENS_FILE（600），install.sh 会沿用，不想沿用就删掉重跑"

# ---- 2. 代码与协议层（app/ 是安装包，state/ 是数据，升级只换 app/）---------
say "安装代码到 $AGENT_HOME/app"
rm -rf $AGENT_HOME/app
mkdir -p $AGENT_HOME/app
cp -R $REPO/core $REPO/nodes $REPO/protocol $AGENT_HOME/app/
cp $REPO/package.json $AGENT_HOME/app/package.json
# CLI agent 声明表：与 swap.sh 同一份约定（节点侧起 codex / claude 要读它）。
if [ -f "$REPO/cli-agents.json" ]; then cp "$REPO/cli-agents.json" "$AGENT_HOME/app/cli-agents.json"; fi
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

# ---- 3b. 传输加密（自签证书）----------------------------------------------
# 默认开：局域网里没有公网 CA 可用，自签 + 控制面显式信任这张 CA 才是
# 真正能挡住冒充的最小做法。DSH_TLS=0 可以显式退回明文。
TLS_CERT=""; TLS_KEY=""; TLS_REQUIRE=""
if [[ ${DSH_TLS:-1} != 0 ]]; then
  say "准备传输加密证书"
  CERT_DIR=$AGENT_HOME/certs
  # 额外 SAN 必须显式写 --san 再接取值，不能靠「变量非空才展开」那一类写法把
  # --san 与取值一次展开出来：
  # zsh 默认不做单词切分（SH_WORD_SPLIT 关着），整串会变成一个参数，
  # certs.mjs 报「未知选项 --san DNS:...」—— 而这台机器跑证书的正是 zsh。
  gen_certs() {  # gen_certs [额外 SAN]
    if [[ -n ${1:-} ]]; then
      "$NODE_BIN" "$REPO/deploy/certs.mjs" --dir "$CERT_DIR" --san "$1"
    else
      "$NODE_BIN" "$REPO/deploy/certs.mjs" --dir "$CERT_DIR"
    fi
  }
  if [[ ! -f $CERT_DIR/node.pem || ! -f $CERT_DIR/node-key.pem ]]; then
    gen_certs "${DSH_TLS_SAN:-}" || die "证书生成失败（没有 openssl？可 DSH_TLS=0 退回明文，但不推荐）"
  fi
  TLS_CERT=$CERT_DIR/node.pem
  TLS_KEY=$CERT_DIR/node-key.pem
  TLS_REQUIRE=1
  print -r -- "  控制面要信任这张 CA：$CERT_DIR/ca.pem"
else
  print -u2 "警告：DSH_TLS=0，节点将以明文 HTTP 提供 API"
fi

# ---- 4. 渲染 plist（两个服务：agent + llmbridge）---------------------------
say "渲染 launchd plist"
render() {
  sed -e "s#__AGENT_HOME__#$AGENT_HOME#g" \
      -e "s#__NODE__#$NODE_BIN#g" \
      -e "s#__GW_TOKEN__#$GW_TOKEN#g" \
      -e "s#__BRIDGE_TOKEN__#$BRIDGE_TOKEN#g" \
      -e "s#__NODE_ID__#$NODE_ID#g" \
      -e "s#__GATEWAY_ALLOW__#$GATEWAY_ALLOW#g" \
      -e "s#__WIRE_ALLOW__#$WIRE_ALLOW#g" \
      -e "s#__TLS_CERT__#$TLS_CERT#g" \
      -e "s#__TLS_KEY__#$TLS_KEY#g" \
      -e "s#__TLS_REQUIRE__#$TLS_REQUIRE#g" "$1" > "$2"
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
SCHEME=http
[[ -n $TLS_CERT ]] && SCHEME=https
probe() { if [[ -n $TLS_CERT ]]; then curl -s --cacert "$TLS_CERT" "$@"; else curl -s "$@"; fi; }
check "agent     /health" probe -m 8 -H "X-DSH-Token: $GW_TOKEN" "$SCHEME://127.0.0.1:8800/health"
check "llmbridge /models" probe -m 10 -o /dev/null -w "%{http_code}" "http://127.0.0.1:8899/v1/models"
check "exec 8767 /ping  " probe -m 5 "$SCHEME://127.0.0.1:8767/ping"
check "exec 8765 /ping  " curl -s -m 5 "http://127.0.0.1:8765/ping"

say "launchd 状态"
launchctl list | grep 'local.dsh' || print -r -- "  (无)"

if (( fail )); then
  print -u2 "有服务没起来，查日志： tail -50 $AGENT_HOME/logs/*.err.log"
  exit 1
fi
print -r -- ""
if [[ -n $TLS_CERT ]]; then
  FP=$("$NODE_BIN" "$REPO/deploy/certs.mjs" --dir "$AGENT_HOME/certs" --check | awk '/sha256/{print $2}')
  print -r -- "传输加密：已开启（$SCHEME，8800 / 8767）"
  print -r -- "控制面（Windows）的 nodes.json 加上这一段，之后 GW_NODE 指到名字即可："
  print -r -- ""
  SHORT=$(hostname -s | tr 'A-Z' 'a-z')
  print -r -- "  {"
  print -r -- "    \"version\": 1,"
  print -r -- "    \"self\": \"$SHORT\","
  print -r -- "    \"nodes\": {"
  print -r -- "      \"$SHORT\": {"
  print -r -- "        \"url\": \"https://$(hostname -s).local:8800\","
  print -r -- "        \"wire\": \"https://$(hostname -s).local:8767\","
  print -r -- "        \"ca\": \"$AGENT_HOME/certs/ca.pem\","
  print -r -- "        \"pin\": \"$FP\","
  print -r -- "        \"token_env\": \"GW_TOKEN\""
  print -r -- "      }"
  print -r -- "    }"
  print -r -- "  }"
  print -r -- ""
  print -r -- "网关令牌（控制面设 GW_TOKEN）：$GW_TOKEN"
  print -r -- "直连令牌（控制面设 DSH_WIRE_TOKEN）：$BRIDGE_TOKEN"
else
  print -u2 "注意：节点是明文 HTTP。要加密：去掉 DSH_TLS=0 重跑本脚本。"
fi
if [[ "$GATEWAY_ALLOW" == "127.0.0.1,::1" ]]; then
  print -r -- ""
  print -r -- "白名单当前只放行本机。跨机访问需要放行控制面 IP，例如："
  print -r -- "  DSH_GATEWAY_ALLOW=<控制面IP>,127.0.0.1,::1 DSH_WIRE_ALLOW=<控制面IP>,127.0.0.1,::1 ./deploy/mac/install.sh"
  print -r -- "（漏了会看到 403 peer_not_allowed）"
fi
print -r -- ""
print -r -- "INSTALL_OK  节点已就绪；Windows 侧跑 node deploy/check.mjs 做端到端确认。"
