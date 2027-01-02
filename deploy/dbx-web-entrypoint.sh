#!/bin/sh
set -eu

case "${1:-}" in
    dbx-web|/usr/local/bin/dbx-web) ;;
    -h|--help|/help) set -- dbx-web "$@" ;;
    *) exec "$@" ;;
esac

# 只把支持的固定值写入首页属性，其他环境变量不进入浏览器。
locale=${DBX_WEB_LOCALE:-}
theme=${DBX_WEB_THEME:-}
case "$locale" in
    ""|az|en|es|fr|id|it|ja|ko|pt-BR|pl|ru|th|tr|zh-CN|zh-TW) ;;
    *) echo "Ignoring unsupported DBX_WEB_LOCALE" >&2; locale= ;;
esac
case "$theme" in
    ""|light|dark|system) ;;
    *) echo "Ignoring unsupported DBX_WEB_THEME" >&2; theme= ;;
esac

if [ -n "$locale$theme" ]; then
    # 首页使用私有临时副本，其余资源保持原路径，兼容只读静态目录。
    static=$(cd "${DBX_STATIC_DIR:-/app/static}" && pwd)
    runtime=$(mktemp -d "${TMPDIR:-/tmp}/dbx-web-assets.XXXXXXXX")
    for asset in "$static"/*; do
        [ "$asset" = "$static/index.html" ] && continue
        ln -s "$asset" "$runtime/"
    done
    sed "s/<html /<html data-dbx-default-locale=\"$locale\" data-dbx-default-theme=\"$theme\" /" \
        "$static/index.html" > "$runtime/index.html"
    export DBX_STATIC_DIR="$runtime"
fi
exec "$@"
