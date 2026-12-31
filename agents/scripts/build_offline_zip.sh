#!/usr/bin/env bash
set -euo pipefail

# Build offline ZIP bundles for each platform.
# Usage: ./scripts/build_offline_zip.sh <release-dir>
# The release-dir must contain agent-registry.json, raw driver artifacts, and dbx-jre-*.tar.zst.
# If offline-jdbc/jdbc is present, it is included as the managed JDBC payload.

RELEASE_DIR="$(cd "${1:?Usage: build_offline_zip.sh <release-dir>}" && pwd)"

if [ ! -f "$RELEASE_DIR/agent-registry.json" ]; then
  echo "ERROR: agent-registry.json not found in $RELEASE_DIR"
  exit 1
fi

# Only tagged releases advertise the versioned layout. Registries published
# before this field existed must still resolve their original asset URLs.
suffix=""
if [[ "${GITHUB_REF_NAME:-}" =~ ^agents-(v[0-9]+[.][0-9]+[.][0-9]+)$ ]]; then
  suffix="-${BASH_REMATCH[1]}"
  python3 - "$RELEASE_DIR/agent-registry.json" "${suffix#-}" <<'PYTHON'
import json, sys
from pathlib import Path

path = Path(sys.argv[1])
registry = json.loads(path.read_text(encoding="utf-8"))
registry["offline_bundle_version"] = sys.argv[2]
path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PYTHON
fi

PLATFORMS=(
  "macos-aarch64"
  "macos-x64"
  "linux-x64"
  "linux-aarch64"
  "windows-x64"
  "windows-aarch64"
)

STAGING=$(mktemp -d)
trap 'rm -rf "$STAGING"' EXIT

for platform in "${PLATFORMS[@]}"; do
  WORK="$STAGING/$platform"
  mkdir -p "$WORK/jre" "$WORK/drivers"

  cp "$RELEASE_DIR/agent-registry.json" "$WORK/"

  if [ -d "$RELEASE_DIR/offline-jdbc/jdbc" ]; then
    cp -R "$RELEASE_DIR/offline-jdbc/jdbc" "$WORK/"
  fi

  # Copy all JRE archives for this platform
  JRE_COUNT=0
  for jre_file in "$RELEASE_DIR"/dbx-jre-*-"$platform".tar.zst; do
    [ -f "$jre_file" ] || continue
    cp "$jre_file" "$WORK/jre/"
    JRE_COUNT=$((JRE_COUNT + 1))
  done

  if [ "$JRE_COUNT" -eq 0 ]; then
    echo "SKIP $platform (no JRE found)"
    rm -rf "$WORK"
    continue
  fi

  # Copy all driver JARs (platform-independent)
  for jar_file in "$RELEASE_DIR"/dbx-agent-*.jar; do
    [ -f "$jar_file" ] || continue
    cp "$jar_file" "$WORK/drivers/"
  done

  for native_file in "$RELEASE_DIR"/dbx-agent-*-"$platform" "$RELEASE_DIR"/dbx-agent-*-"$platform".exe; do
    [ -f "$native_file" ] || continue
    cp "$native_file" "$WORK/drivers/"
  done

  # The SQLite SSH worker executes on the remote SSH host, so its Linux binaries
  # must ship in every bundle: the desktop platform never matches them, which
  # otherwise leaves the worker missing from offline packages (#8987).
  for worker_file in "$RELEASE_DIR"/dbx-agent-sqlite-worker-*-linux-x64 \
      "$RELEASE_DIR"/dbx-agent-sqlite-worker-*-linux-aarch64; do
    [ -f "$worker_file" ] || continue
    cp "$worker_file" "$WORK/drivers/"
  done

  ZIP_NAME="dbx-agents-offline-${platform}${suffix}.zip"
  ZIP_ENTRIES=(agent-registry.json jre/ drivers/)
  [ -d "$WORK/jdbc" ] && ZIP_ENTRIES+=(jdbc/)
  (cd "$WORK" && zip -r "$RELEASE_DIR/$ZIP_NAME" "${ZIP_ENTRIES[@]}")
  SIZE=$(du -h "$RELEASE_DIR/$ZIP_NAME" | cut -f1)
  echo "Created $ZIP_NAME ($SIZE)"
done

echo "Done."
