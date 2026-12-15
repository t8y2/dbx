#!/usr/bin/env bash
# 在麒麟 V10 / UOS 实机上直接编译兼容外壳并组包。
#
#   sudo 权限用于一次性安装构建依赖；之后全程用户态。
#
#   compat/kylin/build-on-target.sh                 # 只出外壳
#   WEB_BIN=/path/dbx-web-bin DIST=/path/dist \
#     compat/kylin/build-on-target.sh --package      # 顺带组包
#
# 前置：机器已能访问 rustup 与系统软件源；`dbx-web-bin` 建议直接取官方
# `DBX_<ver>_<arch>-browser-static.tar.gz` 里的静态产物（零 glibc 依赖），
# 再用本脚本产出 glibc 2.31 基线的外壳，二者合成一个包。
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
do_package=0
[ "${1:-}" = "--package" ] && do_package=1

arch="$(uname -m)"
case "$arch" in
  x86_64) package_arch="amd64" ;;
  aarch64) package_arch="aarch64" ;;
  *) echo "不支持的架构：$arch" >&2; exit 2 ;;
esac

echo "== 基线检查 =="
echo "  发行版: $(. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME")"
echo "  glibc : $(getconf GNU_LIBC_VERSION | awk '{print $2}')"

install_deps() {
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends \
      ca-certificates curl pkg-config build-essential binutils file \
      libgtk-3-dev libwebkit2gtk-4.0-dev libdbus-1-dev
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y gcc gcc-c++ make pkgconf-pkg-config binutils file \
      gtk3-devel webkit2gtk4.0-devel
  else
    echo "未识别的包管理器，请手动安装 gtk3-devel 与 webkit2gtk-4.0-devel" >&2
    exit 1
  fi
}

if ! pkg-config --exists gtk+-3.0 2>/dev/null || ! pkg-config --exists webkit2gtk-4.0 2>/dev/null; then
  echo "== 安装构建依赖（需要 sudo）=="
  install_deps
else
  echo "== 构建依赖已就绪 =="
fi

if ! command -v cargo >/dev/null 2>&1; then
  echo "== 安装 Rust 工具链 =="
  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.88.0
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

echo "== 编译外壳 =="
cd "$repo_root/compat/kylin/shell"
version=$(bash "$repo_root/compat/kylin/version.sh")
DBX_SHELL_BUILD="$version" cargo build --release --locked
mkdir -p "$repo_root/out"
cp target/release/dbx-desktop "$repo_root/out/dbx-desktop.$package_arch"

echo "== ELF 门禁 =="
bin="$repo_root/out/dbx-desktop.$package_arch"
max_glibc="$(objdump -T "$bin" | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1)"
echo "  最高 GLIBC 符号: $max_glibc"
if [ "$(printf 'GLIBC_2.28\n%s\n' "$max_glibc" | sort -V | tail -1)" != "GLIBC_2.28" ]; then
  echo "外壳 GLIBC 符号超过 2.28，本机底盘过新，请改在 debian:bullseye 容器里构建" >&2
  exit 1
fi
readelf -d "$bin" | grep NEEDED | sed 's/^/  /'
if readelf -d "$bin" | grep -qE 'libwebkit2gtk-4\.1|libsoup-3\.0'; then
  echo "外壳错误链接 4.1/soup3" >&2
  exit 1
fi

if [ "$do_package" = 1 ]; then
  : "${WEB_BIN:?--package 需要 WEB_BIN=/path/to/dbx-web-bin}"
  : "${DIST:?--package 需要 DIST=/path/to/dist}"
  bash "$repo_root/compat/kylin/package.sh" \
    --version "$version" \
    --arch "$package_arch" \
    --shell "$bin" \
    --web-bin "$WEB_BIN" \
    --dist "$DIST" \
    --icon "$repo_root/src-tauri/icons/128x128.png" \
    --out "$repo_root/out/kylin"
fi

echo "完成：$repo_root/out/dbx-desktop.$package_arch"
