#!/usr/bin/env bash
# 在 debian:bullseye（glibc 2.31）容器内构建 GTK3 + WebKitGTK 4.0 外壳。
#
#   compat/kylin/build-shell.sh [amd64|aarch64] [输出路径]
#
# 无参数时按宿主架构构建，产物默认 out/dbx-desktop。
# 要求宿主装有 docker，且能与目标架构匹配（aarch64 需 arm64 机器或 qemu binfmt）。
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
host_arch="$(uname -m)"
default_arch="amd64"
case "$host_arch" in
  aarch64 | arm64) default_arch="aarch64" ;;
esac

target_arch="${1:-$default_arch}"
output="${2:-$repo_root/out/dbx-desktop}"

case "$target_arch" in
  amd64 | aarch64) ;;
  *) echo "unsupported arch: $target_arch (expected amd64 or aarch64)" >&2; exit 2 ;;
esac

mkdir -p "$(dirname "$output")"

docker run --rm \
  -v "$repo_root:/w" \
  -w /w \
  -e DBX_SHELL_BUILD="$(bash "$repo_root/compat/kylin/version.sh")" \
  -e TARGET_ARCH="$target_arch" \
  debian:bullseye bash -lc '
    set -euo pipefail
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y --no-install-recommends \
      ca-certificates curl git pkg-config build-essential binutils file \
      libgtk-3-dev libwebkit2gtk-4.0-dev libdbus-1-dev
    rm -rf /var/lib/apt/lists/*

    libc_version="$(getconf GNU_LIBC_VERSION | awk "{print \$2}")"
    echo "构建基底 glibc: $libc_version"
    if [ "$(printf "2.31\n%s\n" "$libc_version" | sort -V | tail -1)" != "2.31" ]; then
      echo "构建基底 glibc 高于 2.31，产物会在麒麟 V10 上启动失败" >&2
      exit 1
    fi
    echo "webkit2gtk-4.0: $(pkg-config --modversion webkit2gtk-4.0)"

    curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.88.0 >/dev/null
    . "$HOME/.cargo/env"
    cd compat/kylin/shell
    cargo build --release --locked
    cp target/release/dbx-desktop "/w/out/dbx-desktop.$TARGET_ARCH"

    bin="/w/out/dbx-desktop.$TARGET_ARCH"
    max_glibc="$(objdump -T "$bin" | grep -oE "GLIBC_[0-9.]+" | sort -V | tail -1)"
    echo "最高 GLIBC 符号: $max_glibc"
    if [ "$(printf "GLIBC_2.28\n%s\n" "$max_glibc" | sort -V | tail -1)" != "GLIBC_2.28" ]; then
      echo "外壳 GLIBC 符号超过 2.28（UOS 20 / 龙芯麒麟 上会起不来）" >&2
      exit 1
    fi
    readelf -d "$bin" | grep -E "NEEDED" | sed "s/^/  /"
    if readelf -d "$bin" | grep -qE "libwebkit2gtk-4\.1|libsoup-3\.0"; then
      echo "外壳错误链接 4.1/soup3（信创系统只有 4.0/soup2）" >&2
      exit 1
    fi
    if ! readelf -d "$bin" | grep -qE "libwebkit2gtk-4\.0"; then
      echo "外壳没有链接 libwebkit2gtk-4.0" >&2
      exit 1
    fi
  '

if [ "$(cd "$(dirname "$repo_root/out/dbx-desktop.$target_arch")" && pwd)/$(basename "$repo_root/out/dbx-desktop.$target_arch")" != "$(cd "$(dirname "$output")" && pwd)/$(basename "$output")" ]; then
  mv -f "$repo_root/out/dbx-desktop.$target_arch" "$output"
fi
echo "外壳已生成：$output"
