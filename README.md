# 云盘助手（caiyun）· 飞牛 fnOS / Docker 部署 + 通知面板

把中国移动云盘的「每日签到 / 做任务 / 领云朵」搬到 NAS 上跑，附一套可视化通知设置面板。

- 上游服务端：[3238614968/caiyun](https://github.com/3238614968/caiyun) v1.1.2（Go，MIT）
- 本项目做的是**部署与运维层**：Docker 封装、飞牛 FPK 打包、跨域白名单自动维护、
  跑批推送、连败任务自动下架、实时进度、通知设置面板

> 本仓库**不含**上游二进制与前端产物，也不含任何账号数据。首次部署用
> `scripts/fetch-release.sh` 从上游 Release 拉取并校验 SHA256。

## 它解决什么问题

上游项目本身能跑，但在 NAS 上长期无人值守时有一堆实际问题，这里逐个补掉了：

| 问题 | 本项目的做法 |
| --- | --- |
| 一次跑批 15–25 分钟，期间网页什么都不变，不知道是不是卡死 | `manage.sh watch` 实时进度（在跑哪个账号、最近动作、已用时）；跑完自动推送汇总 |
| 上游只要批内有一个任务失败，整个 operation 就标 `failed`，天天报错 | 推送改为解析 `task_logs` 的真实 成功/待办/失败 分布，并区分「待办」与「失败」 |
| 咪咕饭点/晚安这类时间窗任务每 20 分钟一轮，混进汇总就是刷屏 | 按任务类型过滤，默认不推送只含窗口任务的批次 |
| 上游活动下线后任务天天失败，白跑还刷日志 | 连续 N 天全失败且从未成功的任务自动下架，并推送说明 |
| 换了 IP / 用主机名访问，登录就报「跨域来源未被允许」 | 每次启动重算跨域白名单（所有网卡 IP + 主机名 + 80 端口形态 + 自定义域名，带安全网） |
| 日志无上限，跑一年能吃掉系统盘 | compose 统一 `json-file max-size=10m max-file=3` |
| 备份只有库没有密钥，恢复后账号全废 | 备份打成 tar（db + `.env`），恢复前自动快照 |
| 面板改不了通知设置 | `/notify/` 设置页（本仓库 `notify-admin/`），复用面板 admin 账号登录 |

## 快速开始

```bash
git clone <this-repo> caiyun && cd caiyun

# 1. 拉取上游 v1.1.2 发行产物（自动校验 SHA256）
./scripts/fetch-release.sh

# 2. 生成配置（会随机生成全部密钥）
cp .env.example .env    # 然后按注释把 CHANGE_ME 换成随机值（可用 openssl rand -hex 32）

# 3. 起服务
sudo ./manage.sh up
sudo ./manage.sh status
```

打开 `http://<NAS-IP>:8790`，用 `.env` 里的 `BOOTSTRAP_ADMIN_USERNAME` / `PASSWORD` 登录，
先去「账号」添加云盘账号，再点一次「立即执行」确认能跑通。

通知设置在 `http://<NAS-IP>:8790/notify/`，用同一个管理员账号登录。

## 通知设置面板

| 分区 | 可配置 |
| --- | --- |
| 总开关 | 一键关掉所有推送（签到照常跑） |
| 推送渠道 | WxPusher / 自定义 Webhook / 不推送；AppToken 脱敏显示，留空即不修改 |
| 事件开关 | 跑批完成汇总 / 连败任务自动下架 / 异常告警 |
| 跑批参数 | 静默期秒数、回溯窗口、不推送的任务类型 |
| 自动下架 | 开关 + 连续失败天数（关闭后只做预演） |
| 最近记录 | 最近的推送/跳过日志，能看出「为什么没推」 |

保存即写 `notify.json`，下一轮定时任务自动生效，无需重启。

### 为什么是一个独立 sidecar

上游的 Go 二进制和前端 SPA 都是预编译产物，加页面就得 fork 上游。
所以设置页做成一个小容器（`notify-admin/`，python:3.12-alpine，只依赖标准库），
由 nginx 以 `/notify/` 反向代理进同一站点，用户看到的仍是同一个地址。

nginx 的 trust 脚本只写 `/tmp` 下的文件、不改 `conf.d/default.conf`，
因此可以用 compose 挂载自定义 nginx.conf，**不用重建前端镜像**。

### 侧边栏入口：就地展开，不跳页面

设置页通过 nginx `sub_filter` 在 `index.html` 末尾插 `nav-inject.js?v=N`，
由它在运行时往侧边栏追加「通知设置」菜单项（不 fork 前端 SPA）。

点它**不会跳转**：把面板原本的内容区临时隐藏，在它原来的位置就地展开设置面板
（`iframe` 装 `/notify/?embed=1`），侧边栏始终可见可点。
关闭 / `Esc` / 点其它菜单项 都会还原内容区，原页面状态不丢。

实现上特意**不做像素测量**：直接塞进侧边栏的父容器、用 `flex: 1` 占满剩余宽度。
一开始用 `position: fixed` + 量侧边栏宽度，结果量到过 240 和 519 两个值
（侧边栏有宽度过渡 / 首帧重排），浮层会留出一条约 280px 的缝。

### 缓存住了旧页面 / 旧脚本的坑

`index.html` 早期没有任何缓存头，浏览器按启发式新鲜度长期复用注入前的旧副本，
表现为侧边栏少了这一项、按 F5 才好，且下次再进又没了。两层防护：

- `location /` 对 HTML 文档导航 `302` 到带 `__v` 的同路径（静态资源不受影响），
  换掉旧缓存键；302 用 `absolute_redirect off` 发相对地址（容器内监听 8080）。
- 注入用的 `<script>` 带版本号 `?v=N`，改了 js 就 bump 一次，绕开旧副本。

同一个坑还会咬到 bind mount：`sed -i` 会换 inode，容器里的 nginx 仍读旧文件，
改完要么 `--force-recreate` 前端容器，要么用不换 inode 的方式写文件。

若某个浏览器还留着更早的旧副本，**硬刷新一次**（Ctrl+Shift+R）即可，之后不会再出现。

## 上游已知问题与库层修复

上游后端是预编译产物，这里不 fork，只做**库层/运维层**的补救。
`./manage.sh fix-db` 检查，`./manage.sh fix-db --apply` 执行（幂等，`up` 时会自动跑一次）。

### 1. 单时间点抢兑任务被排到 00:00（已修）

建任务时如果只传 `restock_times`（单值）而不传 `scheduled_exchange_time`，
后端把空串写进 `exchange_tasks.scheduled_exchange_time`，MySQL 的 TIME 列把它变成
`00:00:00`。而调度器 `exchangeTaskCandidateTimes()` 的规则是「scheduled 非空就优先用它」——
非空判断成立，真正的时间被丢弃，任务只在每天 0 点尝试，永远等不到 10:00 / 16:00 补货。

前端向导单时间点会同时传两个字段，所以只在直接调 API 时踩到。

修法：`BEFORE INSERT / BEFORE UPDATE` 触发器把**单值** `restock_times` 回填到
`scheduled_exchange_time`（多时间点任务不动，真正的 00:00 任务也不动）。

### 2. `system_configs` 缺 `exchange_enabled` 行（已修）

worker 每轮执行都要 `SELECT … key_name='exchange_enabled'`，命中 0 行——功能按默认开启
处理，不影响使用，但每次白查一次库。补一行 `exchange_enabled=true`。

### 3. 月度保护按「分类」判定，粒度过粗（已修，用补丁版后端）

`exchange_monthly_guard.go` 里 `exchangeMonthlySeriesForProduct()` 优先用
`product.category` 当系列键。而这些商品的分类是「其他权益奖品」这种大桶
（云空间月卡 / tokens 叠加包 / 各种会员全在里面），于是：

- 一个账号本月兑任意一件，**同分类所有商品**都不能再兑；
- 兑成功后连新建同分类任务都会被 400 拦（`本月已兑换同系列商品，已触发月度保护`）；
- 锁同时写在 `exchange_records` 和 Redis `exchange:series:<uid>:<rule>:<yyyy-mm>:<系列>`。

`patches/monthly-series.patch` 把这处判定改成：

1. 音乐 / 视频 / 流量 / 外卖 / 奶茶 / 咖啡这些已知大类，**仍然按大类合并**（同类权益不重复兑）；
2. 分类是「大杂烩」（`其他权益奖品` / `未知分类*` / 空）时，改用**商品家族**当系列键
   —— 名字去掉 `周卡/月卡/季卡/年卡` 后的部分：

   | 商品 | 系列 |
   | --- | --- |
   | 移动云盘100G云空间**月卡** | 移动云盘100g云空间 |
   | 移动云盘100G云空间**年卡** | 移动云盘100g云空间（同系列，互斥） |
   | 移动云盘1T云空间月卡 | 移动云盘1t云空间（不同系列，可各兑一件） |
   | 移动云盘100万tokens叠加包 | 移动云盘100万tokens（不同系列） |

重建镜像：

```bash
git clone --depth 1 https://github.com/3238614968/caiyun /tmp/caiyun
./scripts/build-backend-patched.sh /tmp/caiyun
docker tag caiyun-backend:patched caiyun-backend:local && ./manage.sh up
```

回滚原版：`docker tag caiyun-backend:pre-patch caiyun-backend:local && ./manage.sh up`。

> 注意：这是**唯一**需要 fork 上游代码的地方（补丁 45 行，只碰一个文件）。
> 上游发新版时 `git apply` 可能冲突，届时按同样思路重打一次即可。

解除某个账号的本月限制（只影响本地判定，上游记账不变）：

```bash
# 1) 删本地兑换记录（月度保护按 exchange_records 查）
docker exec caiyun-mysql mysql -uroot -p"$PW" \
  -e "use caiyun; delete from exchange_records where exchange_rule_id=<rule_id> and status='success'"
# 2) 删 Redis 里那把同系列锁，否则仍然拦
docker exec caiyun-redis redis-cli -a "$RP" --scan --pattern 'exchange:series:*'
docker exec caiyun-redis redis-cli -a "$RP" del 'exchange:series:1:<rule_id>:<yyyy-mm>:category:<分类>'
```

## 通知中心「清空」后又回来

**现象**：点「清空」，通知列表清空；刷新页面，刚才清掉的通知又全部回来，未读红点也回来了。

**原因**：不是浏览器缓存的问题，是服务端在重放。

上游把每条实时事件都写进 `web_socket_messages`，客户端重连时按 `is_delivered = 0`
把「未投递」的消息全部补发一遍。但面板前端走的是 SSE（`/events`），而 `ws/sse.go`
里那条路径**刻意不 ACK**（注释大意：HTTP 响应写完不代表客户端真收到了）。
结果所有消息永远停在未投递状态，保留期又是 7 天（`WSMessageRetentionDays = 7`）——
每次刷新页面，服务端就把这 7 天积压的事件完整喂一遍，前端照单全收转成通知。

「清空」只清了浏览器 `localStorage` 里的那份副本，服务端并不知道。

**处理**：`bin/caiyun-ws-clean.sh` 每 10 分钟把「已经过去 10 分钟」的未投递消息
标记成已投递（`is_delivered = 1` + `delivered_at` + `acked_at`）。重放窗口于是只剩最近
10 分钟：

- 断线重连、刷新页面仍然能补到刚刚错过的消息；
- 几小时前的历史事件不会再被反复喂给新开的页面，清空之后就是真的空了。

```bash
./manage.sh ws-clean                 # 手动跑一次（默认 10 分钟阈值）
./bin/caiyun-ws-clean.sh --minutes 0 # 把存量全部标记为已投递（首次部署时用）
```

cron 由 `./manage.sh install-cron` 一并安装（`*/10`）。

> 定时任务装在 **root** 的 crontab 下（脚本要用 `sudo docker`）。`manage.sh`
> 在非 root 身份执行时会自动走 `sudo -n crontab`，避免同一份任务同时落进普通用户
> 的 crontab 而重复执行。

## 跑批进度（每个账号一行）

**问题**：面板右下角只有「后台操作 执行中」，一条 operation 里串行跑 30+ 个任务，
跑 20 多分钟也看不出跑到第几个；5 个账号并发时更是完全看不出谁跑到哪。

**上游为什么没有**：`TaskRunner.RunSelectedContext()` 在任务循环里啥都不上报，
整条 operation 只在全部跑完时落库；`operations` 表也没有 progress 字段，
前端 `ActivityDock.vue` 只渲染 `type` + `status`。

**做法**（`patches/task-progress.patch`，3 个文件）：

1. 新增 `services.TaskProgressHook`（默认 nil，API 进程不设置，因此不会重复推送）；
2. `RunSelectedContext()` 每个任务边界回调一次：`{user_id, account_id, index, total, task_type, status}`；
3. worker 启动时注入 hook，用现成的 ws hub 推 `task.progress` 事件。

**前端不改 SPA，也不另开卡片**：面板右下角本来就有 `ActivityDock`，直接接管它的标题区。
`progress-widget.js` 按 `account_id` 维护一份进度表，**每个账号一行**：

```
跑批进度 5/5 个账号
━━━━━━━━━━━━━━━━━━          ← 总体进度条（画在标题下方）
138****3412 ████████ 14/14
136****3412 ████████ 14/14
147****4367 ████████ 14/14
147****1412 ████░░░░  7/14
182****6336 ██░░░░░░  3/14
```

实现细节：

- 只改 `strong` / `small` 的 **textContent**，多行用 `white-space: pre-line` 渲染，
  不往 Vue 管理的节点里插子元素；
- 进度条用 `::before` + CSS 变量 `--caiyun-progress` 画，画在标题下方，
  避免和最后一行混在一起被误读成某个账号的进度；
- 跑批期间隐藏底部重复的「后台操作 执行中」行（`:has()` 选择器），失败/完成的行照常保留；
- `MutationObserver` 盯着浮层，Vue 重渲染把文案盖回就补写；
- 单个账号 5 分钟没动静就不再多算，全部 150 秒没事件恢复原文案；
- 浮层不存在（登录页）才退回独立小卡片。

数字是**本轮实际要跑的任务数**：当天已成功过的任务会被跳过，所以第二次手动触发
可能显示 `14/14` 而不是 `32/32`，这是真实工作量，不是少算。

重建镜像与前端注入：

```bash
./scripts/build-backend-patched.sh /path/to/caiyun   # 两个补丁一起打
docker tag caiyun-backend:patched caiyun-backend:local && ./manage.sh up
```

## 目录

```
bin/                运维脚本
  caiyun-env.sh       共享环境（路径解析 / docker / sql / push）
  caiyun-report.sh    跑批结束汇总推送（cron 每 5 分钟）
  caiyun-autotune.sh  连败任务自动下架（cron 每天 09:30）
  caiyun-watch.sh     实时进度
  caiyun-run.sh       走 API 立刻触发一轮
  caiyun-origins.sh   重算跨域白名单
  notify-config.py    notify.json 读写与默认值（唯一真相）
  notify_push.py      统一推送出口（WxPusher / Webhook）
notify-admin/       通知设置面板（sidecar）
nginx/              nginx.conf + 受信代理脚本
backend/            后端镜像 Dockerfile + 25 个迁移脚本
frontend/           前端镜像 Dockerfile（产物由 fetch-release.sh 下载）
fpk/                飞牛 FPK 打包层（manifest / cmd / config / wizard / ui）
scripts/            辅助脚本
manage.sh           运维入口
```

## 飞牛中继 / 域名访问

后端校验跨域用的是**精确匹配**。内网用 IP 或主机名没问题，但走飞牛中继时
浏览器带的 Origin 是 `https://xxxxxxxx-0.<你的>.fnos.net` 这类子域，枚举不完。

处理方式：nginx 只把这一类域名归一化成白名单里的常量 `http://caiyun.internal`，
其它来源原样透传、继续受 `ALLOWED_ORIGINS` 约束。

```nginx
map $http_origin $caiyun_origin {
    default                                               $http_origin;
    ""                                                    "";
    "~*^https?://[a-z0-9][a-z0-9-]*\.xiguabb\.fnos\.net$"  "http://caiyun.internal";
}
```

- 自己的 DDNS/HTTPS 反代域名：写进 `allowed-origins.extra`，再 `manage.sh refresh-origins`
- 想让**任意**域名都能用：把上面 `default` 改成 `http://caiyun.internal`（会失去来源白名单的意义，不建议）

安全性没有削弱：跨站写操作仍被 `X-CSRF-Token` 双提交校验拦住；即使跨站请求发出去了，
浏览器也会因响应头里的 ACAO 与实际来源不一致而读不到结果。

## 数据在哪

| 内容 | 位置 |
| --- | --- |
| 数据库 | docker 命名卷 `caiyun_mysql-data`（**不要 `compose down -v`**） |
| Redis | docker 命名卷 `caiyun_redis-data` |
| 全部密钥 | 仓库目录下的 `.env`（600，已 gitignore） |
| 通知配置 | 仓库目录下的 `notify.json`（600，已 gitignore，面板写入） |
| 推送/跳过日志 | `scripts.log` |
| 备份 | `backups/`（`manage.sh backup` 生成，含 `.env` 副本） |

迁移到新机器：`manage.sh backup` 拿到 tar → 在新机器恢复 `.env` → `manage.sh restore <tar>`。

## 常用命令

```bash
sudo ./manage.sh status            # 容器状态 + 访问地址
sudo ./manage.sh watch             # 跑批实时进度
sudo ./manage.sh logs [服务]       # 跟踪日志，默认 worker
sudo ./manage.sh run-now           # 立刻跑一轮
sudo ./manage.sh report --test     # 发一条推送测试
sudo ./manage.sh report            # 立刻汇总推送（不等静默期）
sudo ./manage.sh autotune          # 预演自动下架；加 --apply 才真下架
sudo ./manage.sh backup            # 备份库 + .env 到 backups/
sudo ./manage.sh restore --list    # 查看备份；restore <文件> 恢复
sudo ./manage.sh refresh-origins   # 重算跨域白名单并生效
sudo ./manage.sh install-cron      # 安装定时任务（推送 / 自动下架）
```

## 飞牛 FPK 打包

`fpk/` 是飞牛应用中心的打包层（manifest、生命周期脚本、安装向导、桌面入口），
把整个 compose 栈做成可安装的应用。要点：

- `manifest` 的 `checksum` 是 `app.tgz` 的 **md5**
- 安装时现场生成全部密钥，**包内不含任何账号数据**
- `cmd/main` 用幂等方式做：生成 `.env` → 导入内置镜像 → `compose up -d` → 等就绪 → 装 cron
- 镜像 tag 必须与 tar 内 `RepoTags` 完全一致（否则会出现「镜像导入成功却报失败」）
- 跨域白名单在每次启动时重算，**不能一刀切排除 `br-*`**（飞牛开虚拟机后主网卡可能就叫 `br-eth0`）

## 注意

- `DATA_ENCRYPTION_KEYS` 一旦丢失，库里已存账号的凭证就再也解不开。
  备份要连 `.env` 一起打包（`manage.sh backup` 已经这么做）。
- 别用 `docker compose down -v`，会连数据卷一起删。
- 跨域白名单是精确匹配；用域名/反代访问时，把地址写进 `allowed-origins.extra`。

## 许可

本仓库的部署与运维代码以 MIT 发布。上游服务端版权归 [3238614968/caiyun](https://github.com/3238614968/caiyun) 所有（MIT）。
本仓库不包含上游二进制，首次部署时从上游 Release 下载。
