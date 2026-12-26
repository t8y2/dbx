# Run by AppleScript after authorization. Paths are passed as arguments.
set -eu

app_path=$1
update_path=$2
work_dir=$(/usr/bin/mktemp -d "${app_path%/*}/.tauri_updated_app.XXXXXX")
previous_app="$work_dir/current_app"
staged_app="$work_dir/updated_app"
installed=false

finish() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ "$installed" = false ] && { [ -e "$previous_app" ] || [ -L "$previous_app" ]; }; then
        if [ -e "$app_path" ] || [ -L "$app_path" ] || ! /bin/mv -h "$previous_app" "$app_path"; then
            printf 'Could not restore the previous app. It is available at %s\n' "$previous_app" >&2
            exit 1
        fi
    fi
    /bin/rm -rf "$work_dir"
    exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

# Copy across volumes before changing the installed app. Both moves then stay
# on the destination volume, and a partial copy is confined to the staging dir.
/usr/bin/ditto "$update_path" "$staged_app"
if [ ! -f "$staged_app/Contents/Info.plist" ]; then
    printf 'The staged update is missing Contents/Info.plist\n' >&2
    exit 1
fi
/bin/mv -h "$app_path" "$previous_app"
if [ -e "$app_path" ] || [ -L "$app_path" ]; then
    printf 'Another item appeared at the app path during replacement: %s\n' "$app_path" >&2
    exit 1
fi
/bin/mv -h "$staged_app" "$app_path"
installed=true
