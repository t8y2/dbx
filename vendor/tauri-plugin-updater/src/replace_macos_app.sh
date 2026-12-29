# Run by AppleScript after authorization. Paths are passed as arguments.
set -eu

app_path=$1
update_path=$2
work_dir=$(/usr/bin/mktemp -d "${app_path%/*}/.tauri_updated_app.XXXXXX")
previous_app="$work_dir/current_app"
staged_app="$work_dir/updated_app"
installed=false

move_app_exclusively() {
    # Rename the bundle to the exact destination and fail if it already exists.
    /usr/bin/osascript -l JavaScript -e '
        ObjC.import("Foundation");
        ObjC.import("string");
        ObjC.bindFunction("__error", ["int *", []]);
        ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
        function run(args) {
            const RENAME_EXCL = 0x00000004;
            if ($.renamex_np(args[0], args[1], RENAME_EXCL) !== 0) {
                const error = $.__error()[0];
                throw new Error("Could not move " + args[0] + " to " + args[1] + ": " + $.strerror(error));
            }
        }
    ' "$1" "$2"
}

finish() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ "$installed" = false ] && { [ -e "$previous_app" ] || [ -L "$previous_app" ]; }; then
        if ! move_app_exclusively "$previous_app" "$app_path"; then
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
move_app_exclusively "$app_path" "$previous_app"
move_app_exclusively "$staged_app" "$app_path"
installed=true
