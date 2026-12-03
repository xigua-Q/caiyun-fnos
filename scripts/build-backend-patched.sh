#!/usr/bin/env bash
# 用上游源码 + patches/monthly-series.patch 重建后端镜像。
#
# 背景：月度保护按 product.category 判定，而这些商品的分类是「其他权益奖品」大桶，
# 结果一个账号本月兑任意一件，同分类所有商品都不能再兑。补丁把「大杂烩分类」的
# 系列键改成按商品家族（去掉周卡/月卡/季卡/年卡后的名字），同家族仍然互斥，
# 不同家族可以各兑一件。
#
# 用法:
#   ./scripts/build-backend-patched.sh <上游源码目录> [GOPROXY]
# 例:
#   git clone --depth 1 https://github.com/3238614968/caiyun /tmp/caiyun
#   ./scripts/build-backend-patched.sh /tmp/caiyun
#
# 产物: caiyun-backend:patched（原来的 local 会被打成 caiyun-backend:pre-patch 备份）
set -euo pipefail

SRC="${1:-}"
GOPROXY_ARG="${2:-https://goproxy.cn,direct}"
[ -n "$SRC" ] || { sed -n '2,16p' "$0"; exit 1; }
[ -d "$SRC/backend" ] || { echo "不是上游仓库根目录: $SRC" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -d "$HERE/patches" ] || { echo "找不到 patches 目录: $HERE/patches" >&2; exit 1; }

DK="docker"
docker info >/dev/null 2>&1 || DK="sudo -n docker"

echo "== 1/4 应用补丁 =="
cd "$SRC"
for p in "$HERE"/patches/*.patch; do
    [ -f "$p" ] || continue
    name="$(basename "$p")"
    if git apply --check "$p" >/dev/null 2>&1; then
        git apply "$p" && echo "  已应用 $name"
    elif patch -p1 --dry-run < "$p" >/dev/null 2>&1; then
        patch -p1 < "$p" >/dev/null && echo "  已应用 $name (patch)"
    else
        echo "  $name 已应用或冲突，跳过"
    fi
done

echo "== 2/4 编译（golang 镜像内构建，GOPROXY=$GOPROXY_ARG）=="
cd "$SRC/backend"
$DK build --target builder \
    --build-arg "GOPROXY=$GOPROXY_ARG" \
    --build-arg "VERSION=patched" \
    --build-arg "COMMIT=$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo unknown)-monthly-series-patch" \
    --build-arg "BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    -t caiyun-build:tmp .

echo "== 3/4 取出二进制 =="
cid="$($DK create caiyun-build:tmp)"
tmpbin="$(mktemp -d)/caiyun-linux.patched"
$DK cp "$cid:/out/caiyun" "$tmpbin" >/dev/null
$DK rm "$cid" >/dev/null

echo "== 4/4 打成部署镜像（沿用本项目的 debian 基础镜像）=="
build_ctx="$(mktemp -d)"
cp "$tmpbin" "$build_ctx/caiyun-linux"
cp "$HERE/backend/Dockerfile" "$build_ctx/Dockerfile"
$DK build -t caiyun-backend:patched -f "$build_ctx/Dockerfile" "$build_ctx"

$DK tag caiyun-backend:local caiyun-backend:pre-patch 2>/dev/null || true

cat <<EOF

完成。切换到补丁版：
  docker tag caiyun-backend:patched caiyun-backend:local
  ./manage.sh up
回滚到原版：
  docker tag caiyun-backend:pre-patch caiyun-backend:local
  ./manage.sh up
EOF
