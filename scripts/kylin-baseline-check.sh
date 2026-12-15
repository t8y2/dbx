#!/usr/bin/env bash
# 麒麟 V10 / 统信 UOS 桌面端适配基线自检。
#
# 用法：
#   ./scripts/kylin-baseline-check.sh
#   ./scripts/kylin-baseline-check.sh --tarball DBX-0.6.80-linux-amd64-kylin.tar.gz
#
# 退出码：0 全部通过；1 存在阻断项（FAIL）；2 参数错误。
set -uo pipefail

TARBALL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tarball)
      TARBALL="${2:-}"
      shift 2
      ;;
    -h | --help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

pass_count=0
warn_count=0
fail_count=0
declare -a FAILURES=()

pass() { printf '  [ OK ] %s\n' "$1"; pass_count=$((pass_count + 1)); }
warn() { printf '  [WARN] %s\n' "$1"; warn_count=$((warn_count + 1)); }
fail() {
  printf '  [FAIL] %s\n' "$1"
  fail_count=$((fail_count + 1))
  FAILURES+=("$1")
}

# version_ge <actual> <required>：语义化三段版本比较
version_ge() {
  printf '%s\n%s\n' "$2" "$1" | sort -V -C
}

echo "== 系统信息 =="
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  printf '  distro      : %s %s\n' "${NAME:-unknown}" "${VERSION:-${VERSION_ID:-}}"
fi
printf '  kernel      : %s\n' "$(uname -r)"
printf '  arch        : %s\n' "$(uname -m)"

echo
echo "== 架构 =="
case "$(uname -m)" in
  x86_64 | aarch64) pass "架构 $(uname -m) 在适配范围内" ;;
  *) warn "架构 $(uname -m) 不在首批适配范围（x86_64 / aarch64）" ;;
esac

echo
echo "== glibc =="
glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
if [ -n "$glibc" ]; then
  printf '  glibc       : %s\n' "$glibc"
  if version_ge "$glibc" "2.31"; then
    pass "glibc >= 2.31（麒麟 V10 SP1 主基线）"
  elif version_ge "$glibc" "2.28"; then
    warn "glibc $glibc 低于 2.31，属 UOS/龙芯底线区间：外壳需按 2.28 构建"
  else
    fail "glibc $glibc 低于 2.28，需另立构建基线"
  fi
else
  fail "无法读取 glibc 版本（缺少 getconf？）"
fi

echo
echo "== WebKitGTK / GTK3 =="
if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists webkit2gtk-4.0; then
  webkit_dev="$(pkg-config --modversion webkit2gtk-4.0)"
  printf '  webkit2gtk-4.0 (dev): %s\n' "$webkit_dev"
  pass "存在 webkit2gtk-4.0 开发包（可在本机编译外壳）"
else
  webkit_dev=""
  warn "无 webkit2gtk-4.0 开发包；仅运行时不影响（外壳在 CI 的 bullseye 容器编译）"
fi
for soname in libwebkit2gtk-4.0.so.37 libsoup-2.4.so.1 libgtk-3.so.0; do
  if ldconfig -p 2>/dev/null | grep -q "$soname"; then
    pass "运行时存在 $soname"
  else
    fail "运行时缺少 $soname"
  fi
done
for soname in libwebkit2gtk-4.1.so.0 libsoup-3.0.so.0; do
  if ldconfig -p 2>/dev/null | grep -q "$soname"; then
    warn "本机存在 $soname —— 产物绝不能链接它（4.1/soup3 在其他信创机器上不存在）"
  fi
done
if command -v dpkg >/dev/null 2>&1; then
  dpkg -l 2>/dev/null | grep -E 'libwebkit2gtk-4\.0-37' | awk '{printf "  package     : %s %s\n", $2, $3}'
  dpkg -l 2>/dev/null | grep -E 'libgtk-3-0' | awk '{printf "  package     : %s %s\n", $2, $3}'
fi

echo
echo "== WebKit 沙箱前置（bwrap / 非特权 userns）=="
if command -v bwrap >/dev/null 2>&1; then
  bwrap_ok=1
  bwrap --ro-bind / / --unshare-user --dev /dev true >/dev/null 2>&1 || bwrap_ok=0
  if [ "$bwrap_ok" = 1 ]; then
    pass "bubblewrap 可创建非特权命名空间"
  else
    warn "bubblewrap 不可用：外壳需设 WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1"
  fi
else
  warn "未安装 bubblewrap：外壳需设 WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1"
fi
userns="$(sysctl -n kernel.unprivileged_userns_clone 2>/dev/null || echo unknown)"
printf '  unprivileged_userns_clone: %s\n' "$userns"

echo
echo "== GPU / 渲染相关 =="
printf '  session     : %s\n' "${XDG_SESSION_TYPE:-unknown}"
if [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
  warn "Wayland 会话：WebKit 走 EGL 路径，需实测花屏；必要时 WEBKIT_DISABLE_DMABUF_RENDERER=1"
else
  pass "X11 会话（首选路径）"
fi
if command -v glxinfo >/dev/null 2>&1; then
  glxinfo -B 2>/dev/null | grep -E 'OpenGL renderer' | sed 's/^/  /'
fi

echo
echo "== 输入法与字体 =="
if pgrep -x fcitx5 >/dev/null 2>&1 || pgrep -x fcitx >/dev/null 2>&1; then
  pass "检测到 fcitx 进程"
elif pgrep -x ibus-daemon >/dev/null 2>&1; then
  pass "检测到 ibus 进程"
else
  warn "未检测到输入法进程：请手动确认能输入中文（GTK3 IM module）"
fi
if fc-list 2>/dev/null | grep -qE 'Noto Sans CJK|WenQuanYi|Source Han'; then
  pass "存在中文字体"
else
  warn "未找到常见中文字体，界面可能方框（装 fonts-noto-cjk）"
fi

echo
echo "== 磁盘与 /tmp =="
avail_kb="$(df -Pk / | awk 'NR==2 {print $4}')"
if [ "${avail_kb:-0}" -gt $((5 * 1024 * 1024)) ]; then
  pass "根分区可用 ${avail_kb}KB"
else
  warn "根分区可用 ${avail_kb}KB，建议 > 5GB"
fi
tmp_opts="$(findmnt -no OPTIONS /tmp 2>/dev/null || true)"
case "$tmp_opts" in
  *noexec*) warn "/tmp 为 noexec：后端可执行文件不得释放到 /tmp（外壳已原地执行）" ;;
  *) pass "/tmp 未禁用 noexec（仍建议不依赖 /tmp）" ;;
esac
if command -v dbus-run-session >/dev/null 2>&1; then
  pass "存在 dbus-run-session（无头冒烟需要）"
else
  warn "缺少 dbus-run-session：无头冒烟需装 dbus-x11"
fi

if [ -n "$TARBALL" ]; then
  echo
  echo "== 兼容包冒烟：$TARBALL =="
  if [ ! -f "$TARBALL" ]; then
    fail "找不到 $TARBALL"
  else
    work="$(mktemp -d)"
    if tar -xzf "$TARBALL" -C "$work"; then
      launcher="$(find "$work" -maxdepth 3 -type f -name dbx-desktop | head -n1)"
      if [ -z "$launcher" ]; then
        for candidate in "$work"/DBX/bin/dbx-desktop "$work"/*/bin/dbx-desktop; do
          [ -x "$candidate" ] && launcher="$candidate" && break
        done
      fi
      if [ -n "$launcher" ]; then
        max_glibc="$(objdump -T "$launcher" 2>/dev/null | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1)"
        printf '  最高 GLIBC 符号: %s\n' "${max_glibc:-未知}"
        if [ -n "$max_glibc" ] && version_ge "2.31" "${max_glibc#GLIBC_}"; then
          pass "外壳 GLIBC 符号 <= 2.31"
        else
          fail "外壳 GLIBC 符号超出 2.31（$max_glibc）"
        fi
        if readelf -d "$launcher" 2>/dev/null | grep -qE 'libwebkit2gtk-4\.1|libsoup-3\.0'; then
          fail "外壳错误链接 4.1/soup3"
        else
          pass "外壳未链接 4.1/soup3"
        fi
        if "$launcher" --smoke-test; then
          pass "--smoke-test 通过"
        else
          fail "--smoke-test 失败（后端启动/登录链路异常）"
        fi
      else
        fail "包内未找到 bin/dbx-desktop"
      fi
    else
      fail "解包失败：$TARBALL"
    fi
    rm -rf "$work"
  fi
fi

echo
echo "== 汇总 =="
printf '  OK: %d   WARN: %d   FAIL: %d\n' "$pass_count" "$warn_count" "$fail_count"
if [ "$fail_count" -gt 0 ]; then
  printf '  阻断项：\n'
  for item in "${FAILURES[@]}"; do printf '   - %s\n' "$item"; done
  exit 1
fi
exit 0
