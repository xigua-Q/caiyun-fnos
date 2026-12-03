#!/usr/bin/env bash
# 云盘助手（caiyun）— 飞牛 NAS 管理脚本
#
# 手工部署：本文件在 /vol2/1000/docker/caiyun/
# FPK 安装：本文件在 /vol<N>/@appcenter/caiyun/，状态在 /vol<N>/@appdata/caiyun/
#
# 路径一律现场推导，两种布局通用。
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR" || exit 1

# shellcheck source=bin/caiyun-env.sh
. "$DIR/bin/caiyun-env.sh"

DC="$DK compose"
if [ -f "$DIR/compose/docker-compose.yml" ]; then
    COMPOSE_ARGS=(-f "$DIR/compose/docker-compose.yml" --project-directory "$VAR_DIR" --env-file "$ENV_FILE")
elif [ -f "$DIR/docker-compose.yml" ]; then
    COMPOSE_ARGS=(-f "$DIR/docker-compose.yml" --env-file "$ENV_FILE")
else
    COMPOSE_ARGS=()
fi

dc() { $DC -p caiyun "${COMPOSE_ARGS[@]}" "$@"; }

usage() {
    cat <<USAGE
云盘助手 管理脚本

日常
  ./manage.sh status        容器状态 + 访问地址 + 数据目录
  ./manage.sh watch         跑批实时进度（Ctrl-C 退出）
  ./manage.sh logs [容器]   跟踪日志，默认 worker

任务
  ./manage.sh run-now       立刻排队跑一轮所有账号
  ./manage.sh report        立刻推送上次跑批汇总（不等静默期）
  ./manage.sh report --test 发一条推送测试消息
  ./manage.sh refresh-origins  重算跨域白名单（换 IP/用主机名访问时用）
  ./manage.sh autotune      立刻执行「连败任务自动下架」（默认只报告，加 --apply 才改）
  ./manage.sh tasks         看当前上架/下架任务数
  ./manage.sh fix-db        检查并修复上游已知的库层问题（抢兑时间 / 配置缺失）
  ./manage.sh ws-clean      清理通知重放队列（清空后又回来的根因）

备份恢复
  ./manage.sh backup        备份数据库 + .env（含加密密钥）到 backups/
  ./manage.sh restore <备份文件>      恢复（会先自动快照当前状态）
  ./manage.sh restore --list          列出可用备份

服务
  ./manage.sh up | down | restart | ps | creds

自动任务（cron）
  ./manage.sh install-cron    安装定时推送/自动下架
  ./manage.sh uninstall-cron  移除

数据目录: $VAR_DIR
USAGE
}

addr() {
    local p ip
    p="$(env_get CAIYUN_HTTP_PORT)"; [ -z "$p" ] && p=8790
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    echo "http://${ip:-127.0.0.1}:${p}"
}

cmd_backup() {
    local ts tmp out
    ts="$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$BACKUP_DIR"
    out="${BACKUP_DIR}/caiyun-${ts}.tar.gz"
    tmp="$(mktemp -d)"
    $DK exec caiyun-mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --events --databases caiyun' 2>/dev/null \
        | gzip -1 > "${tmp}/db.sql.gz"
    if [ ! -s "${tmp}/db.sql.gz" ]; then
        rm -rf "$tmp"
        echo "备份失败：mysqldump 无输出，检查 caiyun-mysql 是否在运行" >&2
        return 1
    fi
    # .env 必须一起备份：DATA_ENCRYPTION_KEYS 丢了，库里账号密文就永久解不开
    cp -a "$ENV_FILE" "${tmp}/env.backup" 2>/dev/null
    {
        echo "caiyun backup"
        echo "created_at=$(date '+%F %T')"
        echo "schema_ok=1"
    } > "${tmp}/MANIFEST"
    tar czf "$out" -C "$tmp" . 2>/dev/null
    rm -rf "$tmp"
    chmod 600 "$out" 2>/dev/null
    echo "已备份: $out ($(du -h "$out" | cut -f1))"
    echo "内容: db.sql.gz + env.backup（含 DATA_ENCRYPTION_KEYS）"
    echo "⚠ 该文件等同账号总钥匙，请另存到你自己的加密备份盘"
}

cmd_restore() {
    local src="${1:-}" tmp pre
    if [ "$src" = "--list" ] || [ -z "$src" ]; then
        echo "可用备份（$BACKUP_DIR）："
        ls -lht "$BACKUP_DIR"/caiyun-*.tar.gz "$BACKUP_DIR"/*.sql.gz 2>/dev/null | head -20 || echo "（暂无）"
        return 0
    fi
    [ -f "$src" ] || { echo "备份文件不存在: $src" >&2; return 1; }
    $DK inspect -f '{{.State.Status}}' caiyun-mysql 2>/dev/null | grep -q running \
        || { echo "caiyun-mysql 未运行，先 ./manage.sh up" >&2; return 1; }

    if [ "${2:-}" != "--yes" ]; then
        echo "即将用 $src 覆盖当前数据库，当前数据会先自动快照。"
        printf '确认恢复？输入 yes 继续: '
        read -r ans
        [ "$ans" = "yes" ] || { echo "已取消"; return 1; }
    fi

    # 恢复前自动快照，后悔了还能退回来
    echo "→ 快照当前状态…"
    pre="${BACKUP_DIR}/pre-restore-$(date +%Y%m%d-%H%M%S).tar.gz"
    mkdir -p "$BACKUP_DIR"
    tmp="$(mktemp -d)"
    $DK exec caiyun-mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --databases caiyun' 2>/dev/null \
        | gzip -1 > "${tmp}/db.sql.gz"
    [ -s "${tmp}/db.sql.gz" ] || { rm -rf "$tmp"; echo "快照失败，已中止（不动现有数据）" >&2; return 1; }
    cp -a "$ENV_FILE" "${tmp}/env.backup" 2>/dev/null
    tar czf "$pre" -C "$tmp" . 2>/dev/null
    rm -rf "$tmp"
    echo "  快照: $pre"

    echo "→ 停止 api/worker 写入…"
    $DK stop caiyun-api caiyun-worker >/dev/null 2>&1

    echo "→ 恢复数据库…"
    case "$src" in
        *.tar.gz)
            tmp="$(mktemp -d)"
            tar xzf "$src" -C "$tmp" 2>/dev/null
            if [ ! -s "${tmp}/db.sql.gz" ]; then
                rm -rf "$tmp"; echo "备份包里没有 db.sql.gz，格式不对" >&2; return 1
            fi
            if [ -s "${tmp}/env.backup" ] && [ "${3:-}" = "--with-env" ]; then
                cp -a "$ENV_FILE" "${ENV_FILE}.before-restore" 2>/dev/null
                cp -a "${tmp}/env.backup" "$ENV_FILE"
                echo "  已同时恢复 .env（旧文件留在 .env.before-restore）"
            elif [ -s "${tmp}/env.backup" ]; then
                if ! cmp -s "${tmp}/env.backup" "$ENV_FILE"; then
                    echo "  ⚠ 备份里的 .env 与当前不同（加密密钥可能不一致）"
                    echo "    若账号解密报错，加 --with-env 重新恢复"
                fi
            fi
            if ! zcat "${tmp}/db.sql.gz" | $DK exec -i -e MYSQL_PWD="$MYSQL_PW" caiyun-mysql mysql -uroot; then
                rm -rf "$tmp"; echo "数据库恢复失败（数据可能部分写入），可用快照回滚: $pre" >&2; return 1
            fi
            rm -rf "$tmp"
            ;;
        *.sql.gz)
            zcat "$src" | $DK exec -i -e MYSQL_PWD="$MYSQL_PW" caiyun-mysql mysql -uroot \
                || { echo "恢复失败，可用快照回滚: $pre" >&2; return 1; }
            ;;
        *)
            echo "不认识的备份格式（要 .tar.gz 或 .sql.gz）" >&2; return 1 ;;
    esac

    echo "→ 重启 api/worker…"
    $DK start caiyun-api caiyun-worker >/dev/null 2>&1 || dc up -d
    # api 容器 IP 可能变化，nginx 只在启动时解析上游，必须一起重启
    $DK restart caiyun-frontend >/dev/null 2>&1 || true
    echo "完成。若账号显示「解密失败」，说明密钥与库不匹配，用 $pre 回滚。"
}

# 定时任务装在 root 下（脚本里要 sudo docker）。普通用户直接跑 manage.sh 时
# 如果落到自己的 crontab，就会和 root 那份重复执行，所以这里显式走 sudo。
CRONTAB="crontab"
[ "$(id -u)" -ne 0 ] && CRONTAB="sudo -n crontab"

cmd_install_cron() {
    local bin="$DIR/bin" body
    body=$(cat <<CRON
# >>> caiyun 自动任务（由 manage.sh install-cron 维护，勿手改这段）>>>
*/5 * * * * ${DIR}/bin/caiyun-report.sh >/dev/null 2>&1
30 9 * * * ${DIR}/bin/caiyun-autotune.sh --apply >/dev/null 2>&1
*/10 * * * * ${DIR}/bin/caiyun-ws-clean.sh >/dev/null 2>&1
# <<< caiyun 自动任务 <<<
CRON
)
    local cur
    cur="$($CRONTAB -l 2>/dev/null | sed '/# >>> caiyun 自动任务/,/# <<< caiyun 自动任务/d')"
    printf '%s\n%s\n' "$cur" "$body" | $CRONTAB -
    echo "已写入定时任务（$CRONTAB）："
    $CRONTAB -l | grep -A4 'caiyun 自动任务'
}

cmd_uninstall_cron() {
    local cur
    cur="$($CRONTAB -l 2>/dev/null | sed '/# >>> caiyun 自动任务/,/# <<< caiyun 自动任务/d')"
    printf '%s\n' "$cur" | $CRONTAB -
    echo "已移除 caiyun 定时任务"
}

case "${1:-help}" in
    up)
        dc up -d && dc ps
        # 抢兑时间/配置的库层修复是幂等的，每次启动顺手补一遍，避免重建库后失效
        [ -x "$DIR/bin/caiyun-db-fix.sh" ] && "$DIR/bin/caiyun-db-fix.sh" --apply >/dev/null 2>&1 || true
        ;;
    down)      dc stop -t 75 && echo "已停止（数据保留在 $VAR_DIR）" ;;
    restart)   dc restart && dc ps ;;
    ps)        dc ps ;;
    status)
        dc ps --format 'table {{.Name}}\t{{.Status}}'
        echo
        echo "访问地址 : $(addr)"
        echo "数据目录 : $VAR_DIR"
        echo "备份目录 : $BACKUP_DIR"
        echo "脚本日志 : $LOG_FILE"
        ;;
    logs)
        shift
        $DK logs --tail="${1:-100}" -f "caiyun-${2:-worker}"
        ;;
    watch)     "$DIR/bin/caiyun-watch.sh" "${@:2}" ;;
    report)    "$DIR/bin/caiyun-report.sh" "${@:2}" ;;
    autotune)
        if [ "${2:-}" = "--apply" ]; then
            "$DIR/bin/caiyun-autotune.sh" "${@:2}"
        else
            "$DIR/bin/caiyun-autotune.sh" --dry-run "${@:2}"
            echo
            echo "（这是预演。真要下架：./manage.sh autotune --apply）"
        fi
        ;;
    tasks)
        sql "select concat('已上架: ', sum(is_enabled=1), '  已下架: ', sum(is_enabled=0)) from task_configs where deleted_at is null" 2>/dev/null
        ;;
    run-now)
        "$DIR/bin/caiyun-report.sh" >/dev/null 2>&1 || true
        echo "请在 Web 面板「账号」页点「立即执行」，或用 bin/ 里的脚本走 API 触发。"
        echo "跑起来后另开一个窗口看进度：  ./manage.sh watch"
        ;;
    refresh-origins) "$DIR/bin/caiyun-origins.sh" --apply ;;
    fix-db)    shift; "$DIR/bin/caiyun-db-fix.sh" "$@" ;;
    ws-clean)
        shift
        "$DIR/bin/caiyun-ws-clean.sh" "$@"
        ;;
    backup)    cmd_backup ;;
    restore)   shift; cmd_restore "$@" ;;
    creds)
        echo "管理员账号: admin"
        if [ -f "$DIR/admin-credentials.txt" ]; then
            echo "初始密码: $(grep '^ADMIN_PASSWORD=' "$DIR/admin-credentials.txt" | cut -d= -f2)"
        fi
        echo "（以 Web 界面最后一次修改为准；忘了可在容器内用 bootstrap 命令重置）"
        ;;
    install-cron)   cmd_install_cron ;;
    uninstall-cron) cmd_uninstall_cron ;;
    *) usage ;;
esac
