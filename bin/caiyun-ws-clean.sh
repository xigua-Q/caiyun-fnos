#!/usr/bin/env bash
# 处理「通知中心点了清空，刷新又全回来」。
#
# 上游把每条 WS 事件写进 web_socket_messages，客户端重连时按 is_delivered=0 重放。
# 但前端走的是 SSE（/events），SSE 那条路径刻意不 ACK（见 ws/sse.go 的注释：
# 「写完 HTTP 响应不等于客户端真的收到了」），于是这些消息永远停在未投递状态，
# 每次刷新页面都被完整重放一遍 —— 清空只清了浏览器 localStorage，服务端还在喂。
#
# 这里把「已经过去一段时间」的未投递消息标记为已投递，重放窗口就只剩最近几分钟：
# 真正的断线重连照样能补，历史消息不会再被反复喂给新开的页面。
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR" || exit 1

# shellcheck source=bin/caiyun-env.sh
. "$DIR/bin/caiyun-env.sh"

MINUTES=10
PURGE_DAYS=0

while [ $# -gt 0 ]; do
    case "$1" in
        --minutes) MINUTES="${2:-10}"; shift 2 ;;
        --purge-days) PURGE_DAYS="${2:-0}"; shift 2 ;;
        -h|--help)
            echo "用法: $0 [--minutes N] [--purge-days N]"
            echo "  --minutes N     把 N 分钟前的未投递消息标记为已投递（默认 10）"
            echo "  --purge-days N  顺带删除 N 天前的消息（0 = 不删）"
            exit 0 ;;
        *) echo "未知参数: $1" >&2; exit 1 ;;
    esac
done

case "$MINUTES" in
    ''|*[!0-9]*) echo "--minutes 必须是数字" >&2; exit 1 ;;
esac
case "$PURGE_DAYS" in
    ''|*[!0-9]*) echo "--purge-days 必须是数字" >&2; exit 1 ;;
esac

# 先看现状
BEFORE=$(sql "select count(*) from web_socket_messages where is_delivered = 0;" 2>/dev/null | tail -1)
BEFORE=${BEFORE:-0}

sql "update web_socket_messages
        set is_delivered = 1,
            delivered_at = coalesce(delivered_at, now()),
            acked_at = coalesce(acked_at, now())
      where is_delivered = 0
        and created_at < now() - interval $MINUTES minute;" >/dev/null 2>&1

AFTER=$(sql "select count(*) from web_socket_messages where is_delivered = 0;" 2>/dev/null | tail -1)
AFTER=${AFTER:-0}

if [ "$PURGE_DAYS" -gt 0 ]; then
    sql "delete from web_socket_messages where created_at < now() - interval $PURGE_DAYS day;" >/dev/null 2>&1
fi

# 只在真的有变化时说话（cron 每 10 分钟跑一次，别刷屏）
if [ "$BEFORE" != "$AFTER" ]; then
    log_line "通知重放队列: 未投递 $BEFORE -> $AFTER（阈值 ${MINUTES} 分钟）"
fi

exit 0
