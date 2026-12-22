#!/usr/bin/env bash
# 组装麒麟/UOS 兼容包：系统级 DEB 和 SHA256 校验文件。
#
# 用法：
#   compat/kylin/package.sh \
#     --version "$(bash compat/kylin/version.sh)" --arch amd64 \
#     --shell out/dbx-desktop --web-bin out/dbx-web-bin \
#     --dist dist-kylin --icon src-tauri/icons/128x128.png \
#     --out out/kylin
#
# 硬门禁（任一项失败即中止，绝不产出可疑包）：
#   1. 外壳 ELF 的最高 GLIBC 符号版本 <= 2.28（可用 --glibc-floor 覆盖）
#      —— UOS 20 aarch64（glibc 2.28.34-deepin1）、龙芯麒麟 2.28 都能跑
#   2. 外壳不得链接 libwebkit2gtk-4.1 / libsoup-3.0
#   3. 后端 dbx-web-bin 必须是完全静态（无 interpreter、无共享库依赖）
#   4. 前端产物必须含 index.html
set -euo pipefail

VERSION=""
ARCH=""
SHELL_BIN=""
WEB_BIN=""
DIST_DIR=""
ICON=""
OUT_DIR="out/kylin"
GLIBC_FLOOR="2.28"

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:?}"; shift 2 ;;
    --deb) shift ;; # 兼容旧的本地调用，默认只构建 DEB
    --arch) ARCH="${2:?}"; shift 2 ;;
    --shell) SHELL_BIN="${2:?}"; shift 2 ;;
    --web-bin) WEB_BIN="${2:?}"; shift 2 ;;
    --dist) DIST_DIR="${2:?}"; shift 2 ;;
    --icon) ICON="${2:?}"; shift 2 ;;
    --out) OUT_DIR="${2:?}"; shift 2 ;;
    --glibc-floor) GLIBC_FLOOR="${2:?}"; shift 2 ;;
    -h | --help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

for required in VERSION ARCH SHELL_BIN WEB_BIN DIST_DIR ICON; do
  if [ -z "${!required}" ]; then
    echo "missing --$(echo "$required" | tr '[:upper:]_' '[:lower:]-')" >&2
    exit 2
  fi
done

case "$ARCH" in
  amd64 | aarch64) ;;
  *) echo "unsupported --arch $ARCH (expected amd64 or aarch64)" >&2; exit 2 ;;
esac

for path in "$SHELL_BIN" "$WEB_BIN"; do
  [ -f "$path" ] || { echo "missing file: $path" >&2; exit 1; }
done
[ -f "$DIST_DIR/index.html" ] || { echo "missing frontend build: $DIST_DIR/index.html" >&2; exit 1; }

echo "== 门禁：ELF 审计 =="
max_glibc="$(objdump -T "$SHELL_BIN" 2>/dev/null | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1 || true)"
if [ -z "$max_glibc" ]; then
  echo "无法从 $SHELL_BIN 读取 GLIBC 符号（不是动态 ELF？）" >&2
  exit 1
fi
echo "  外壳最高 GLIBC 符号: ${max_glibc}（上限 GLIBC_${GLIBC_FLOOR}）"
if [ "$(printf '%s\n%s\n' "GLIBC_$GLIBC_FLOOR" "$max_glibc" | sort -V | tail -1)" != "GLIBC_$GLIBC_FLOOR" ]; then
  echo "外壳 GLIBC 符号超出 ${GLIBC_FLOOR}，不能在麒麟 V10 上启动" >&2
  exit 1
fi

if readelf -d "$SHELL_BIN" 2>/dev/null | grep -qE 'libwebkit2gtk-4\.1|libsoup-3\.0'; then
  readelf -d "$SHELL_BIN" | grep -E 'libwebkit2gtk|libsoup' >&2
  echo "外壳错误链接了 4.1/soup3（信创系统只有 4.0/soup2）" >&2
  exit 1
fi
if ! readelf -d "$SHELL_BIN" 2>/dev/null | grep -q 'libwebkit2gtk-4.0'; then
  readelf -d "$SHELL_BIN" >&2 || true
  echo "外壳没有链接 libwebkit2gtk-4.0" >&2
  exit 1
fi
echo "  外壳依赖: $(readelf -d "$SHELL_BIN" | grep -oE 'lib(webkit2gtk|soup|gtk)-[0-9.-]+\.so[.0-9]*' | sort -u | tr '\n' ' ')"

if readelf -l "$WEB_BIN" 2>/dev/null | grep -q 'Requesting program interpreter'; then
  echo "dbx-web-bin 不是完全静态（存在 interpreter）" >&2
  exit 1
fi
if readelf -d "$WEB_BIN" 2>/dev/null | grep -q 'Shared library:'; then
  echo "dbx-web-bin 不是完全静态（存在共享库依赖）" >&2
  exit 1
fi
echo "  dbx-web-bin: 完全静态"

echo "== 组装包 =="
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pkg="$work/DBX"
mkdir -p "$pkg/bin" "$pkg/libexec" "$pkg/share/dbx" "$pkg/share/icons"
cp "$SHELL_BIN" "$pkg/bin/dbx-desktop"
cp "$WEB_BIN" "$pkg/libexec/dbx-web-bin"
chmod +x "$pkg/bin/dbx-desktop" "$pkg/libexec/dbx-web-bin"
cp -a "$DIST_DIR" "$pkg/share/dbx/dist"
cp "$ICON" "$pkg/share/icons/dbx.png"

mkdir -p "$OUT_DIR"
deb_file=$(bash "$(dirname "$0")/package-deb.sh" "$pkg" "$VERSION" "$ARCH" "$OUT_DIR")
(
  cd "$OUT_DIR"
  sha256sum "$deb_file" > "SHA256SUMS-${ARCH}.txt"
  sha256sum -c "SHA256SUMS-${ARCH}.txt"
)
echo "完成：$OUT_DIR/$deb_file"
