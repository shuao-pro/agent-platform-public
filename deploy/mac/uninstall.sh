#!/bin/zsh
# 卸载执行节点：停服务、删 plist。保留 $AGENT_HOME 里的数据（台账、日志、产物）。
#   ./deploy/mac/uninstall.sh            # 默认 $HOME/AgentPlatform
#   DSH_AGENT_HOME=/path ./deploy/mac/uninstall.sh
set -u
AGENT_HOME=${DSH_AGENT_HOME:-$HOME/AgentPlatform}
LA=$HOME/Library/LaunchAgents
U=$(id -u)
for p in agent llmbridge gateway wirecmd cmdserver; do
  launchctl bootout "gui/$U/local.dsh.$p" 2>/dev/null || true
  rm -f "$LA/local.dsh.$p.plist"
done
rm -rf "$AGENT_HOME/app"
echo "UNINSTALL_OK  已停服务并删除 $AGENT_HOME/app（数据目录保留）"
