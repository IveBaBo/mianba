#!/bin/sh
# 巡检看门狗：服务挂了，或活跃时段内超过 2 小时没成功巡检一轮，就推送 Bark；
# 另查备份新鲜度（>26h）、磁盘水位（>85%）、面霸 HTTP 真活（本地 /api/state 非 200）；
# 同一问题最多每 3 小时提醒一次，恢复后推一条「已恢复」
. /etc/ops.env
STAMP=/var/lib/ops/watchdog.alert
mkdir -p /var/lib/ops
msg=""
for s in jobwatch mianba; do systemctl is-active -q "$s" || msg="$msg$s 服务没在运行；"; done
h=$(date +%-H)
# 巡检 8 点开工（config.json 的 activeHours），10 点后才检查，给第一轮留足时间
if [ "$h" -ge 10 ] && [ "$h" -lt 23 ]; then
  last=$(sqlite3 /opt/jobwatch/jobs.db "select max(last_seen) from jobs")
  age=$(( ($(date +%s) - $(date -d "$last" +%s)) / 60 ))
  [ "$age" -gt 120 ] && msg="${msg}巡检已经 ${age} 分钟没成功完成一轮（最近 ${last}）；"
fi

# 备份新鲜度（P1-1'）：backup.sh 每天 03:30 跑完落盘，目录 mtime 就是完成时刻；最新一份超 26 小时说明备份链断了
latest_b=$(ls -1 /root/backups 2>/dev/null | sort | tail -1)
if [ -n "$latest_b" ]; then
  age_b=$(( ($(date +%s) - $(stat -c %Y "/root/backups/$latest_b")) / 3600 ))
  [ "$age_b" -gt 26 ] && msg="${msg}最新备份已是 ${age_b} 小时前（backup.sh 可能失败）；"
else
  msg="${msg}/root/backups 下没有任何备份目录；"
fi

# 磁盘水位：根分区超 85% 告警（备份和 journald 都在这块盘上，满了会连锁）
use=$(df -P / | awk 'NR==2 {gsub("%", "", $5); print $5}')
[ -n "$use" ] && [ "$use" -gt 85 ] && msg="${msg}根分区已用 ${use}%；"

# HTTP 真活：systemd 显示 active 不等于能应答，直接探本地 /api/state（端口随服务端 PORT，默认 8787）
code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${MIANBA_PORT:-8787}/api/state")
[ "$code" != "200" ] && msg="${msg}面霸 HTTP 探活失败（状态 ${code:-连不上}）；"

# Bark 发 iPhone，NTFY_TOPIC 配了再发一份到安卓
bark() {
  [ -n "$BARK_KEY" ] && curl -s -m 15 -o /dev/null -X POST "https://api.day.app/$BARK_KEY" -H 'Content-Type: application/json; charset=utf-8' \
    -d "{\"title\":\"$1\",\"body\":\"$2\",\"group\":\"watchdog\",\"level\":\"$3\"}"
  [ -n "$NTFY_TOPIC" ] && curl -s -m 15 -o /dev/null -X POST "https://ntfy.sh/$NTFY_TOPIC" -H 'Content-Type: application/json; charset=utf-8' \
    -d "{\"topic\":\"$NTFY_TOPIC\",\"title\":\"$1\",\"message\":\"$2\"}"
  [ -n "$BARK_KEY$NTFY_TOPIC" ] || echo "BARK_KEY 和 NTFY_TOPIC 都没配"
}

if [ -n "$msg" ]; then
  echo "异常：$msg"
  if [ ! -f "$STAMP" ] || [ $(( $(date +%s) - $(stat -c %Y "$STAMP") )) -gt 10800 ]; then
    bark "服务器巡检异常" "$msg 看日志：journalctl -u jobwatch -u mianba -u ops-backup -n 50" timeSensitive && touch "$STAMP"
  fi
elif [ -f "$STAMP" ]; then
  echo "已恢复"
  bark "服务器巡检已恢复" "jobwatch 和面霸都正常" active && rm -f "$STAMP"
fi
