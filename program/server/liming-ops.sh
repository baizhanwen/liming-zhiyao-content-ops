#!/bin/sh
# Install as /usr/local/sbin/liming-ops, owned by root. Never run application code as root.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
if [ ! -t 0 ] || [ ! -t 1 ]; then
  echo '请在私有 SSH 终端中操作，远程执行请使用 ssh -t。' >&2
  exit 1
fi
if [ "$(id -u)" != 0 ]; then
  echo '请使用 sudo /usr/local/sbin/liming-ops。' >&2
  exit 1
fi
if [ ! -f /var/lib/liming-ops/operators.sqlite ] || [ ! -f /var/lib/liming-ops/totp.key ] ||
   ! systemctl is-active --quiet liming-ops.service; then
  echo '请先启动 liming-ops.service 并检查运维数据目录。' >&2
  exit 1
fi
if [ "$#" -eq 0 ]; then set -- open; fi
case "$1" in
  open|list) [ "$#" -eq 1 ] || exit 2 ;;
  invite|reset|grant|revoke|disable) [ "$#" -eq 2 ] || exit 2 ;;
  *) echo '用法：liming-ops [open|list|invite 账号|reset 账号|grant 账号|revoke 账号|disable 账号]' >&2; exit 2 ;;
esac
cd /opt/liming/current
runuser -u liming-ops -- /usr/bin/env -i PATH="$PATH" \
  LIMING_OPS_HOME=/var/lib/liming-ops LIMING_OPS_TUNNEL_PORT=13100 \
  /usr/bin/node server/ops/account.mjs --link -- "$@"
if [ "$1" = open ]; then
  printf '%s\n' '请保持此窗口打开。运维结束后按回车关闭连接。'
  IFS= read -r unused || true
fi
