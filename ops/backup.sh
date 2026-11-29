#!/bin/sh
# 每日备份：面霸数据 state.json 和巡检库 jobs.db，存到 /root/backups/<日期>/，保留 30 天
# jobs.db 用 sqlite 在线备份，巡检同时在写也安全；state.json 由面霸原子替换写入，直接复制即可
# 失败告警（P1-1'）：任何一步非零退出都推 Bark——key 来源与 daily.js/watchdog 同一处 /etc/ops.env；
# 缺 BARK_KEY 只记日志跳过，告警路径本身不许再炸。不把主体包进 if 条件位：那会让 set -e 挂起、
# 吞掉中间步骤的失败，函数只带回最后一条命令的状态（本地桩测踩过）。
set -eu
. /etc/ops.env 2>/dev/null || true
BARK_KEY=${BARK_KEY:-}
NTFY_TOPIC=${NTFY_TOPIC:-}

fail_alert() {
  echo "备份失败（exit=$1）：$(date '+%F %T')" >&2
  if [ -n "$BARK_KEY" ]; then
    curl -s -m 15 -o /dev/null -X POST "https://api.day.app/$BARK_KEY" -H 'Content-Type: application/json; charset=utf-8' \
      -d "{\"title\":\"每日备份失败\",\"body\":\"state/jobs 备份没跑成（exit=$1）。看日志：journalctl -u ops-backup -n 50\",\"group\":\"backup\",\"level\":\"timeSensitive\"}" \
      || echo "Bark 推送也失败了（网络问题？）" >&2
  else
    echo "没配 BARK_KEY，无法推送告警" >&2
  fi
  if [ -n "$NTFY_TOPIC" ]; then
    curl -s -m 15 -o /dev/null -X POST "https://ntfy.sh/$NTFY_TOPIC" -H 'Content-Type: application/json; charset=utf-8' \
      -d "{\"topic\":\"$NTFY_TOPIC\",\"title\":\"每日备份失败\",\"message\":\"state/jobs 备份没跑成（exit=$1）。看日志：journalctl -u ops-backup -n 50\"}" \
      || echo "ntfy 推送也失败了（网络问题？）" >&2
  fi
}

# 正常退出（0）不告警；非零退出前把告警补上，退出码原样保留
trap 'rc=$?; [ "$rc" -ne 0 ] && fail_alert "$rc"' EXIT

D=/root/backups/$(date +%F)
mkdir -p "$D"
cp /opt/mianba/data/state.json "$D/state.json"
sqlite3 /opt/jobwatch/jobs.db ".backup '$D/jobs.db'"
gzip -f "$D/state.json" "$D/jobs.db"
find /root/backups -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} +
ls -la "$D"
