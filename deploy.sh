#!/bin/zsh
# 用法：./deploy.sh [--force] [--dry-run] [LLM_KEY]   在本机运行，把代码同步到阿里云 ECS，以 systemd 常驻，并通过 tailscale serve 提供 HTTPS
# 传 key 时写入服务器 /etc/mianba.env 的 LLM_KEY 行（其他行如 JOBS_DB 保留）；不传就沿用服务器上已有的 key
# 服务器地址从环境变量 MIANBA_HOST 读取，也可以写在 .deploy.local 里（已 gitignore），例如 MIANBA_HOST=root@1.2.3.4
# 三道闸（P1-2'，11-28 挤出事故教训从人工 checklist 变成脚本拦）：
#   1. 净检查：工作树有未提交改动直接拒绝（--force 显式越过）
#   2. 部署后核对：rsync 完对关键文件做本地 vs 服务器 sha256 比对，任一不一致非零退出——rsync 报成功不等于服务器上真是这份
#   3. 版本标记：核对通过后把 commit 和部署时间写进服务器 /opt/mianba/DEPLOYED_COMMIT，线上对不上时一眼可查
# --dry-run：只打印将执行的动作，不连服务器（净检查闸照常生效）
set -e
dir=${0:A:h}
force=0 dry=0 key=
for a in "$@"; do
  case $a in
    --force) force=1 ;;
    --dry-run) dry=1 ;;
    *) key=$a ;;
  esac
done
[[ -f $dir/.deploy.local ]] && source $dir/.deploy.local
host=${MIANBA_HOST:?请设置 MIANBA_HOST，或写进 .deploy.local}

# 闸一：净检查。脏树部署 = 部署了说不清来源的东西（11-28 事故根源之一：共享工作区双线互相挤出）
dirty=$(git -C $dir status --porcelain)
if [[ -n $dirty && $force == 0 ]]; then
  print -u2 "工作树不干净，部署前先 commit 或 stash（确认要连脏改动一起上也行：./deploy.sh --force）："
  print -u2 $dirty
  exit 1
fi
commit=$(git -C $dir rev-parse HEAD)

if (( dry )); then
  print "DRY rsync -a --delete（排除 .git/data//.DS_Store/.tokenize/.deploy.local/jobwatch/tools）$dir/ → $host:/opt/mianba/"
else
  rsync -a --delete --exclude .git --exclude data/ --exclude .DS_Store --exclude .tokenize/ --exclude .deploy.local --exclude jobwatch/ --exclude tools/ $dir/ $host:/opt/mianba/
fi

if [[ -n $key ]]; then
  if (( dry )); then
    print "DRY 写服务器 /etc/mianba.env 的 LLM_KEY 行（其余行保留）"
  else
    print -r -- "$key" | ssh $host 'umask 077; k=$(cat); touch /etc/mianba.env
    { grep -v "^LLM_KEY=" /etc/mianba.env || true; echo "LLM_KEY=$k"; } > /etc/mianba.env.tmp && mv /etc/mianba.env.tmp /etc/mianba.env'
  fi
fi

# 闸二：部署后核对。jobwatch/ 本来就不随本脚本同步，核对 rsync 覆盖面内的关键文件
verify=(server.js books.js deploy.sh public/index.html public/styles.css public/app.js public/manifest.json ops/backup.sh ops/watchdog.sh ops/daily.js ops/gitnudge.js ops/install.sh ops/install-mac.sh)
if (( dry )); then
  print "DRY 部署后 sha256 核对 ${#verify} 个关键文件：${verify}"
else
  bad=0
  for f in $verify; do
    l=$(shasum -a 256 "$dir/$f" 2>/dev/null | cut -d' ' -f1)
    r=$(ssh $host "sha256sum /opt/mianba/$f" 2>/dev/null | cut -d' ' -f1)
    if [[ $l != $r ]]; then
      print -u2 "核对不一致：$f（本地 ${l:-读不到} vs 服务器 ${r:-读不到}）"
      bad=1
    fi
  done
  if (( bad )); then
    print -u2 "部署后核对失败：服务器文件与本地不一致，这次部署作废——查 rsync 日志和服务器上谁在动文件，确认后再重跑"
    exit 1
  fi
  print "部署后核对通过：${#verify} 个文件 sha256 与本地一致"
fi

# 闸三：版本标记。核对通过才落（先标记后核对会把没核对过的 commit 说成已部署）；下次部署 rsync --delete 会先删掉它、这里重写
if (( dry )); then
  print "DRY 写服务器 /opt/mianba/DEPLOYED_COMMIT：$commit + 部署时间戳"
else
  print -r -- "$commit" | ssh $host 'umask 022; c=$(cat); printf "%s\ndeployed_at=%s\n" "$c" "$(date "+%F %T %Z")" > /opt/mianba/DEPLOYED_COMMIT.tmp && mv /opt/mianba/DEPLOYED_COMMIT.tmp /opt/mianba/DEPLOYED_COMMIT'
fi

if (( dry )); then
  print "DRY ssh $host：重写 systemd unit + daemon-reload + enable + restart mianba + tailscale serve + is-active"
else
  ssh $host 'set -e
  grep -q "^LLM_KEY=." /etc/mianba.env 2>/dev/null || { echo "服务器上还没有 key，执行 ./deploy.sh <key>" >&2; exit 1; }
  cat > /etc/systemd/system/mianba.service <<EOF
[Unit]
Description=mianba interview helper
After=network-online.target
[Service]
WorkingDirectory=/opt/mianba
EnvironmentFile=/etc/mianba.env
ExecStart=/usr/local/bin/node --experimental-sqlite --no-warnings /opt/mianba/server.js
Restart=always
MemoryMax=200M
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mianba >/dev/null 2>&1
systemctl restart mianba
tailscale serve --bg 8787 >/dev/null
systemctl is-active mianba'
fi
