#!/usr/bin/env bash
# 修复上游后端两个已知问题（幂等，可反复执行，不会重复建对象）
#
# 问题 1：单时间点抢兑任务被排到 00:00
#   创建任务时如果只传 restock_times（单值）而不传 scheduled_exchange_time，
#   后端会把空串写进 exchange_tasks.scheduled_exchange_time，MySQL 的 TIME 列
#   把它变成 '00:00:00'。而调度器 exchangeTaskCandidateTimes() 的规则是
#   「scheduled 非空就优先用它」——非空判断成立，于是真正的时间被丢掉，任务
#   只在每天 0 点尝试，永远等不到 10:00 / 16:00 的补货。
#   前端向导单时间点会同时传两个字段，所以只在直接调 API 时踩到。
#   修法：在库层用 BEFORE INSERT / BEFORE UPDATE 触发器把单值 restock_times
#   回填到 scheduled（不动多时间点任务，也不动真正的 00:00 任务）。
#
# 问题 2：system_configs 缺 exchange_enabled 行
#   worker 每轮执行都要 SELECT 一次 key_name='exchange_enabled'，命中 0 行
#   （功能按默认开启处理，所以不影响使用，但每次白查一次库）。
#   修法：补一行 exchange_enabled=true。
#
# 用法：./manage.sh fix-db      （只检查不改）
#       ./manage.sh fix-db --apply （实际执行）
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=caiyun-env.sh
. "$DIR/bin/caiyun-env.sh"

APPLY=0
for a in "$@"; do
    case "$a" in
        --apply) APPLY=1 ;;
        --help|-h)
            sed -n '2,26p' "$0"
            exit 0
            ;;
    esac
done

[ -n "${MYSQL_PW:-}" ] || { echo "缺少 MYSQL_ROOT_PASSWORD（检查 .env）" >&2; exit 1; }

run_sql_file() {
    $DK exec -i -e MYSQL_PWD="$MYSQL_PW" caiyun-mysql \
        mysql -uroot --default-character-set=utf8mb4 caiyun
}

echo "== 检查现状 =="

trig=$(sql "select count(*) from information_schema.triggers where trigger_schema='caiyun' and trigger_name like 'trg_exchange_tasks_slot_%'" 2>/dev/null)
trig=${trig:-0}
cfg=$(sql "select count(*) from system_configs where key_name='exchange_enabled'" 2>/dev/null)
cfg=${cfg:-0}
bad=$(sql "select count(*) from exchange_tasks where deleted_at is null and restock_times is not null and restock_times <> '' and restock_times not like '%,%' and (scheduled_exchange_time is null or scheduled_exchange_time='00:00:00')" 2>/dev/null)
bad=${bad:-0}

echo "  抢兑时间修复触发器 : ${trig} 个（应为 2）"
echo "  exchange_enabled 行: ${cfg} 行（应为 1）"
echo "  当前受影响的任务   : ${bad} 个（单时间点却排在 00:00）"

if [ "$APPLY" != "1" ]; then
    echo
    echo "以上只是检查。要修复执行：  ./manage.sh fix-db --apply"
    exit 0
fi

echo
echo "== 应用修复 =="

# 复合语句必须走 DELIMITER，CLI 才会把 BEGIN…END 当成一条语句发出去
run_sql_file <<'SQL'
DROP TRIGGER IF EXISTS trg_exchange_tasks_slot_ins;
DROP TRIGGER IF EXISTS trg_exchange_tasks_slot_upd;

DELIMITER $$

CREATE TRIGGER trg_exchange_tasks_slot_ins BEFORE INSERT ON exchange_tasks
FOR EACH ROW
BEGIN
    IF (NEW.scheduled_exchange_time IS NULL OR NEW.scheduled_exchange_time = '00:00:00')
       AND NEW.restock_times IS NOT NULL
       AND NEW.restock_times <> ''
       AND NEW.restock_times NOT LIKE '%,%'
       AND NEW.restock_times NOT LIKE '%，%'
       AND NEW.restock_times NOT LIKE '%;%'
       AND NEW.restock_times <> '00:00:00' THEN
        SET NEW.scheduled_exchange_time = NEW.restock_times;
    END IF;
END$$

CREATE TRIGGER trg_exchange_tasks_slot_upd BEFORE UPDATE ON exchange_tasks
FOR EACH ROW
BEGIN
    IF (NEW.scheduled_exchange_time IS NULL OR NEW.scheduled_exchange_time = '00:00:00')
       AND NEW.restock_times IS NOT NULL
       AND NEW.restock_times <> ''
       AND NEW.restock_times NOT LIKE '%,%'
       AND NEW.restock_times NOT LIKE '%，%'
       AND NEW.restock_times NOT LIKE '%;%'
       AND NEW.restock_times <> '00:00:00' THEN
        SET NEW.scheduled_exchange_time = NEW.restock_times;
    END IF;
END$$

DELIMITER ;
SQL
echo "  触发器已建（INSERT / UPDATE）"

sql "insert into system_configs (key_name, key_value, description)
     select 'exchange_enabled', 'true', '是否启用抢兑功能'
     where not exists (select 1 from system_configs where key_name='exchange_enabled')" >/dev/null
echo "  exchange_enabled 已补齐"

# 已经被写成 00:00 的历史任务：按同样规则纠正（只动单时间点的）
sql "update exchange_tasks
        set scheduled_exchange_time = restock_times
      where deleted_at is null
        and restock_times is not null and restock_times <> ''
        and restock_times not like '%,%' and restock_times not like '%，%' and restock_times not like '%;%'
        and restock_times <> '00:00:00'
        and (scheduled_exchange_time is null or scheduled_exchange_time = '00:00:00')" >/dev/null
n=$(sql "select count(*) from exchange_tasks where deleted_at is null and restock_times is not null and restock_times <> '' and restock_times not like '%,%' and (scheduled_exchange_time is null or scheduled_exchange_time='00:00:00')" 2>/dev/null)
echo "  历史任务已纠正，剩余受影响: ${n:-0} 个"
echo
echo "完成。新建的单时间点任务现在会按 restock_times 的时间执行。"
