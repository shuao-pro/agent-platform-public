#!/bin/zsh
# 远程安全升级：把 install.sh 放进独立 session 再跑，这样它重启服务时不会杀掉自己。
#   ./deploy/mac/upgrade.sh              # 立即返回，日志写 /tmp/dsh-install.log
#   ./deploy/mac/upgrade.sh --wait       # 前台等待并打印日志
set -u
SELF=${0:A}
LOG=${DSH_INSTALL_LOG:-/tmp/dsh-install.log}
[[ "${1:-}" == "--detach" ]] && shift
"$SELF:h/install.sh" --detach "$@" || exit 1
if [[ "${1:-}" != "--wait" && "${2:-}" != "--wait" ]]; then
  exit 0
fi
# 等待结束标记（最多 180s）
for i in {1..180}; do
  if grep -qE 'INSTALL_OK|^!!' "$LOG" 2>/dev/null; then break; fi
  sleep 1
done
print -r -- "----- $LOG -----"
cat "$LOG"
grep -q 'INSTALL_OK' "$LOG" || exit 1
