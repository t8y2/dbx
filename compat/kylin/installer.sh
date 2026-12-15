#!/usr/bin/env bash
# DBX 麒麟/UOS 兼容包自解压安装器（末尾拼接 tar.gz 负载，不要单独执行本文件）。
#
#   ./DBX-<version>-linux-<arch>-installer            安装到用户目录（无需 root）
#   ./DBX-<version>-linux-<arch>-installer --dry-run  只打印影响清单，一个字节都不写
#   ./DBX-<version>-linux-<arch>-installer --uninstall 卸载（保留数据目录）
#
# 如果所在目录是 noexec（常见于 /media、U 盘），直接执行会报「权限不够」，
# 此时用 `bash ./DBX-...-installer` 或先复制到 $HOME 再运行，两种方式等价。
set -euo pipefail

APP_ID="com.dbx.desktop"
APP_NAME="DBX"
APP_VERSION="__APP_VERSION__"

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
APP_DIR="$DATA_HOME/$APP_ID/app"
DESKTOP_DIR="$DATA_HOME/applications"
BIN_DIR="$HOME/.local/bin"
DESKTOP_FILE="$DESKTOP_DIR/dbx.desktop"
LAUNCHER_LINK="$BIN_DIR/dbx"

DATA_DIR="$DATA_HOME/$APP_ID/data"

info() { printf '\033[32m[dbx]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[dbx]\033[0m %s\n' "$*" >&2; }

# 只读预演：把将要创建/覆盖/保留的每一项都列出来，不写盘。
describe() {
  local path="$1" label="$2"
  if [ -e "$path" ]; then
    local size kind
    if [ -d "$path" ]; then kind="目录"; size="$(du -sh "$path" 2>/dev/null | awk '{print $1}')"
    else kind="文件"; size="$(du -h "$path" 2>/dev/null | awk '{print $1}')"; fi
    printf '  %-34s %s（已存在，%s %s，mtime %s）\n' "$label" "$path" "$kind" "$size" "$(date -r "$path" '+%F %T' 2>/dev/null || echo '?')"
  else
    printf '  %-34s %s（不存在，将新建）\n' "$label" "$path"
  fi
}

dry_run() {
  echo "== DBX $APP_VERSION 安装影响预演（不会写入任何文件）=="
  echo
  echo "当前身份：$(id -un 2>/dev/null || echo unknown)    HOME=$HOME"
  echo "XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}"
  echo
  echo "将创建/覆盖："
  describe "$APP_DIR" "程序目录（整目录替换）"
  describe "$DESKTOP_DIR/dbx.desktop" "应用菜单项"
  describe "$BIN_DIR/dbx" "命令软链"
  for candidate in "${XDG_DESKTOP_DIR:-}" "$HOME/Desktop" "$HOME/桌面"; do
    [ -n "$candidate" ] && [ -d "$candidate" ] && describe "$candidate/dbx.desktop" "桌面图标" && break
  done
  echo
  echo "会保留、绝不删除："
  describe "$DATA_DIR" "用户数据（连接/历史/SQL）"
  echo
  echo "不会触碰："
  echo "  - 系统路径（/usr、/opt、/etc）与包管理器状态：安装器不调用 sudo、不写 dpkg/rpm 数据库"
  echo "  - 其它应用的数据目录（含 dbx-web 在 \$HOME/.dbx-web 或自定义 DBX_DATA_DIR 下的数据）"
  echo "  - 本机已有的 DBX 安装目录之外的任何文件"
  echo

  local conflicts=0
  echo "冲突检测："
  if command -v dpkg >/dev/null 2>&1 && dpkg -l 2>/dev/null | awk '{print $2}' | grep -qx 'dbx'; then
    echo "  [注意] 系统里存在通过 deb 安装的 dbx 包（与本安装互不影响，但 PATH 里可能有同名命令）"; conflicts=$((conflicts + 1))
  fi
  if command -v rpm >/dev/null 2>&1 && rpm -q dbx >/dev/null 2>&1; then
    echo "  [注意] 系统里存在通过 rpm 安装的 dbx 包"; conflicts=$((conflicts + 1))
  fi
  if [ -e "$BIN_DIR/dbx" ] && [ ! -L "$BIN_DIR/dbx" ]; then
    echo "  [注意] $BIN_DIR/dbx 是真实文件而不是软链，安装会覆盖它"; conflicts=$((conflicts + 1))
  fi
  if pgrep -fa 'dbx-desktop|dbx-web-bin' >/dev/null 2>&1; then
    echo "  [注意] 检测到正在运行的 DBX 进程，安装会替换其程序目录，建议先退出"
    pgrep -fa 'dbx-desktop|dbx-web-bin' | sed 's/^/         /'
    conflicts=$((conflicts + 1))
  fi
  local busy_web="" busy_desktop=""
  if command -v ss >/dev/null 2>&1; then
    local listen_ports
    listen_ports="$(ss -ltn 2>/dev/null | awk 'NR>1 {print $4}' | sed 's/.*://' | sort -u)"
    for port in 4224 4225; do
      echo "$listen_ports" | grep -qx "$port" && busy_web="$busy_web $port"
    done
    for port in 47100 47101 47102 47103; do
      echo "$listen_ports" | grep -qx "$port" && busy_desktop="$busy_desktop $port"
    done
  fi
  if [ -n "$busy_web" ]; then
    echo "  [提示] 端口$busy_web 已被占用（很可能是你现有的 dbx-web 服务）；桌面外壳刻意不用这个端口段，互不影响"
  fi
  if ! command -v ss >/dev/null 2>&1; then
    echo "  [提示] 未安装 ss（iproute2），跳过端口占用检测"
  fi
  if [ -n "$busy_desktop" ]; then
    echo "  [提示] 桌面端口段$busy_desktop 已被占用，外壳会顺延到下一个空闲端口（源变化只影响界面偏好缓存）"
  fi
  if [ -n "${DBX_DATA_DIR:-}" ]; then
    echo "  [提示] 环境变量 DBX_DATA_DIR=$DBX_DATA_DIR 生效：运行时数据会写到那里，而不是上面的默认目录"
  fi
  [ "$conflicts" -eq 0 ] && echo "  未发现会阻断安装的冲突"
  echo
  echo "完全撤销：$0 --uninstall && rm -rf \"$DATA_DIR\""
  echo "沙箱试跑（不动真实 HOME）："
  echo "  tmp=\$(mktemp -d); HOME=\$tmp XDG_DATA_HOME=\$tmp/xdg bash \"$0\" --no-desktop-icon"
  echo "  HOME=\$tmp XDG_DATA_HOME=\$tmp/xdg \"\$tmp/xdg/$APP_ID/app/bin/dbx-desktop\""
}

uninstall() {
  rm -rf "$APP_DIR"
  rm -f "$DESKTOP_FILE" "$LAUNCHER_LINK"
  info "已卸载 ${APP_NAME}（数据目录 $DATA_HOME/$APP_ID/data 保留）"
  exit 0
}

NO_DESKTOP_ICON=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --no-desktop-icon) NO_DESKTOP_ICON=1 ;;
    --dry-run | -n) DRY_RUN=1 ;;
  esac
done

if [ "$DRY_RUN" = 1 ]; then
  dry_run
  exit 0
fi

case "${1:-}" in
  --uninstall | -u) uninstall ;;
  --version) echo "$APP_VERSION"; exit 0 ;;
  --help | -h)
    printf 'DBX %s 麒麟兼容版安装器\n\n  %s                      安装（含桌面图标）\n  %s --dry-run           只打印影响清单，不写任何文件\n  %s --no-desktop-icon   安装但不建桌面图标\n  %s --uninstall         卸载（保留数据目录）\n' \
      "$APP_VERSION" "$0" "$0" "$0" "$0"
    exit 0
    ;;
esac

self_dir="$(cd "$(dirname "$0")" && pwd)"
if command -v findmnt >/dev/null 2>&1 && findmnt -no OPTIONS -T "$self_dir" 2>/dev/null | grep -q noexec; then
  warn "$self_dir 所在挂载点是 noexec，直接执行安装器会失败"
  warn "请改用：bash "$0"   或先把文件复制到 \$HOME 再运行"
fi
for tool in awk tar; do
  command -v "$tool" >/dev/null 2>&1 || { warn "缺少 ${tool}，无法解包安装"; exit 1; }
done

payload_line="$(awk '/^__PAYLOAD_BELOW__$/{print NR + 1; exit}' "$0")"
if [ -z "$payload_line" ]; then
  warn "安装器负载缺失（文件被截断？）"
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
tail -n +"$payload_line" "$0" | tar -xzf - -C "$tmp"
[ -d "$tmp/DBX" ] || { warn "负载内容异常，找不到 DBX/ 目录"; exit 1; }

# 覆盖安装，但保留同级 data/（数据目录是 app/ 的兄弟目录）。
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
cp -a "$tmp/DBX/." "$APP_DIR/"
chmod +x "$APP_DIR/bin/dbx-desktop" "$APP_DIR/libexec/dbx-web-bin"

mkdir -p "$DESKTOP_DIR" "$BIN_DIR"
ln -sf "$APP_DIR/bin/dbx-desktop" "$LAUNCHER_LINK"

cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=$APP_NAME
Comment=Open-source database management tool
Exec=$APP_DIR/bin/dbx-desktop
Icon=$APP_DIR/share/icons/dbx.png
Terminal=false
Categories=Development;Database;
StartupWMClass=$APP_ID
Keywords=dbx;database;sql;mysql;postgres;redis;mongodb;
MimeType=text/x-sql;application/sql;x-scheme-handler/dbx;
EOF
update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true

# 把图标装进 hicolor 主题：某些面板（UKUI/Deepin 托盘）只认主题名，不认 SNI pixmap
ICON_SRC="$APP_DIR/share/icons/dbx.png"
if [ -f "$ICON_SRC" ]; then
  for size in 22 24 32 48 64 128 256; do
    icon_dir="$HOME/.local/share/icons/hicolor/${size}x${size}/apps"
    mkdir -p "$icon_dir"
    cp -f "$ICON_SRC" "$icon_dir/dbx.png"
  done
  command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
  info "已注册图标到 hicolor 主题（dbx）"
fi

# 桌面图标：麒麟/UOS 的桌面目录名可能是 Desktop 或「桌面」，优先问 xdg-user-dir。
if [ "$NO_DESKTOP_ICON" = 0 ]; then
  desktop_target=""
  if [ -n "${XDG_DESKTOP_DIR:-}" ] && [ -d "${XDG_DESKTOP_DIR}" ]; then
    desktop_target="$XDG_DESKTOP_DIR"
  elif command -v xdg-user-dir >/dev/null 2>&1; then
    candidate="$(xdg-user-dir DESKTOP 2>/dev/null || true)"
    [ -n "$candidate" ] && [ -d "$candidate" ] && desktop_target="$candidate"
  fi
  if [ -z "$desktop_target" ]; then
    for candidate in "$HOME/Desktop" "$HOME/桌面"; do
      [ -d "$candidate" ] && desktop_target="$candidate" && break
    done
  fi
  if [ -n "$desktop_target" ]; then
    cp "$DESKTOP_FILE" "$desktop_target/dbx.desktop"
    chmod +x "$desktop_target/dbx.desktop"
    # GNOME 系（含 deepin/UOS）需要标记受信任，否则双击提示「不受信任的启动器」。
    gio set "$desktop_target/dbx.desktop" metadata::trusted true 2>/dev/null || true
    info "已创建桌面图标：$desktop_target/dbx.desktop"
  else
    warn "没找到桌面目录，跳过桌面图标（可用安装器 --no-desktop-icon 关闭此提示）"
  fi
fi

cat > "$APP_DIR/uninstall" <<EOF
#!/usr/bin/env bash
set -euo pipefail
rm -rf "$APP_DIR"
rm -f "$DESKTOP_FILE" "$LAUNCHER_LINK"
echo "已卸载 ${APP_NAME}（数据目录 $DATA_HOME/$APP_ID/data 保留）"
EOF
chmod +x "$APP_DIR/uninstall"

info "已安装 $APP_NAME $APP_VERSION 到 $APP_DIR"
info "启动：$APP_DIR/bin/dbx-desktop（或桌面菜单 / ${LAUNCHER_LINK}）"
info "卸载：$APP_DIR/uninstall 或 bash \"$0\" --uninstall"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR 不在 PATH 中，命令行启动请用绝对路径" ;;
esac

exit 0
__PAYLOAD_BELOW__
