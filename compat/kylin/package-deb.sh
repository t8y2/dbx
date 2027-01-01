#!/usr/bin/env bash
# Input is the same audited application tree as the portable archive.
set -euo pipefail
umask 022
export LC_ALL=C COPYFILE_DISABLE=1
app=${1:?usage: package-deb.sh APP VERSION ARCH OUT}
app_version=${2:?missing version}
version=$app_version
case "${3:-}" in
  aarch64|arm64) arch=arm64 ;;
  amd64|x86_64) arch=amd64 ;;
  *) echo "Unsupported Debian architecture" >&2; exit 2 ;;
esac
out=${4:?missing output directory}
# Numeric revisions are newer than the matching upstream release.
if [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[1-9][0-9]*)?$ ]]; then
  :
elif [[ $version =~ ^([0-9]+\.[0-9]+\.[0-9]+)-([a-zA-Z][a-zA-Z0-9.+-]*)$ ]]; then
  version="${BASH_REMATCH[1]}~${BASH_REMATCH[2]}"
else
  echo "Invalid DBX package version: $version" >&2; exit 2
fi
for f in bin/dbx-desktop libexec/dbx-web-bin share/dbx/dist/index.html share/icons/dbx.png; do
  test -s "$app/$f" || { echo "Missing: $app/$f" >&2; exit 1; }
done
for bin in bin/dbx-desktop libexec/dbx-web-bin; do
  machine=$(readelf -h "$app/$bin" | awk '/Machine:/ {print $0}')
  case "$arch:$machine" in
    arm64:*AArch64*|amd64:*X86-64*|amd64:*x86-64*) ;;
    *) echo "$bin architecture mismatch: $arch $machine" >&2; exit 1 ;;
  esac
done
mkdir -p "$out"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
chmod 755 "$root"
prefix=/usr/lib/dbx-kylin
install -d "$root/DEBIAN" "$root$prefix" "$root/usr/bin" "$root/usr/share/applications" \
  "$root/usr/share/icons/hicolor/128x128/apps" "$root/usr/share/doc/dbx-kylin"
cp -R "$app/bin" "$app/libexec" "$app/share" "$root$prefix/"
if [ -n "$(find "$root$prefix" -type l -print -quit)" ]; then
  echo "Unexpected symlink in DBX application payload" >&2; exit 1
fi
find "$root$prefix" -type d -exec chmod 755 {} +
find "$root$prefix" -type f -exec chmod 644 {} +
chmod 755 "$root$prefix/bin/dbx-desktop" "$root$prefix/libexec/dbx-web-bin"
install -m 755 "$(dirname "$0")/postinst" "$root/DEBIAN/postinst"
install -m 755 "$(dirname "$0")/desktop-shortcut" "$root$prefix/libexec/desktop-shortcut"
ln -s ../lib/dbx-kylin/bin/dbx-desktop "$root/usr/bin/dbx-kylin"
cp "$app/share/icons/dbx.png" "$root/usr/share/icons/hicolor/128x128/apps/dbx-kylin.png"
cp "$(dirname "$0")/../../LICENSE" "$root/usr/share/doc/dbx-kylin/copyright"
cat >"$root/usr/share/applications/dbx-kylin.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=DBX (Kylin)
Name[zh_CN]=DBX 信创版
Comment=Database management and SQL client
Exec=/usr/bin/dbx-kylin %U
Icon=dbx-kylin
Terminal=false
Categories=Development;Database;
StartupWMClass=Dbx-desktop
Keywords=dbx;database;sql;mysql;postgres;redis;mongodb;
MimeType=text/x-sql;application/sql;x-scheme-handler/dbx;
DESKTOP
if command -v desktop-file-validate >/dev/null; then
  desktop-file-validate "$root/usr/share/applications/dbx-kylin.desktop"
fi
cat >"$root/DEBIAN/control" <<CONTROL
Package: dbx-kylin
Version: $version
Architecture: $arch
Section: database
Priority: optional
Maintainer: ${DBX_DEB_MAINTAINER:-DBX contributors <t8y2@users.noreply.github.com>}
Homepage: https://github.com/t8y2/dbx
Installed-Size: $(du -sk "$root/usr" | awk '{print $1}')
Depends: libc6 (>= 2.28), libgtk-3-0 (>= 3.24), libglib2.0-0, libdbus-1-3, libwebkit2gtk-4.0-37 (>= 2.36), libjavascriptcoregtk-4.0-18, libsoup2.4-1
Description: DBX database client for Kylin and compatible Linux desktops
 GTK 3 desktop client with a local DBX backend and bundled frontend.
CONTROL
# gzip works even on the older dpkg shipped with Kylin V10.
# Public assets use the app version. Only the control field needs Debian's
# tilde so that the final release upgrades a beta of the same version.
filename="dbx-kylin_${app_version}_${arch}.deb"
dpkg-deb --root-owner-group -Zgzip -z6 --build "$root" "$out/$filename" >&2
printf '%s\n' "$filename"
