#!/usr/bin/env bash
set -euo pipefail

# One-command macOS desktop package builder.
#
# Usage:
#   ./scripts/package-macos.sh              # build app + create DMG
#   ./scripts/package-macos.sh --skip-build # repackage an existing app
#
# Optional environment:
#   APPLE_SIGNING_IDENTITY  Developer ID Application identity. Defaults to ad-hoc signing.
#   DBX_CODESIGN_IDENTITY   Alias for APPLE_SIGNING_IDENTITY.
#   DBX_NOTARY_PROFILE      Keychain profile for `xcrun notarytool`; requires a signing identity.
#   DBX_TARGET              Optional Rust target triple, e.g. aarch64-apple-darwin.
#   DBX_PACKAGE_OUTPUT_DIR  Override the DMG output directory.
#   DBX_MIN_RUSTC           Minimum rustc version. Defaults to 1.94.1.
#   DBX_SKIP_RUST_UPDATE    Set to 1 to fail instead of updating an old stable toolchain.

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root_dir"

usage() {
  cat <<'EOF'
One-command macOS desktop package builder.

Usage:
  ./scripts/package-macos.sh              # build app + create DMG
  ./scripts/package-macos.sh --skip-build # repackage an existing app

Optional environment:
  APPLE_SIGNING_IDENTITY  Developer ID Application identity. Defaults to ad-hoc signing.
  DBX_CODESIGN_IDENTITY   Alias for APPLE_SIGNING_IDENTITY.
  DBX_NOTARY_PROFILE      Keychain profile for `xcrun notarytool`; requires a signing identity.
  DBX_TARGET              Optional Rust target triple, e.g. aarch64-apple-darwin.
  DBX_PACKAGE_OUTPUT_DIR  Override the DMG output directory.
  DBX_MIN_RUSTC           Minimum rustc version. Defaults to 1.94.1.
  DBX_SKIP_RUST_UPDATE    Set to 1 to fail instead of updating an old stable toolchain.
EOF
}

skip_build=0
for arg in "$@"; do
  case "$arg" in
    --skip-build)
      skip_build=1
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      echo "run '$0 --help' for usage" >&2
      exit 2
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "this script packages macOS apps and must run on macOS" >&2
  exit 1
fi

for command in node pnpm rustc cargo codesign hdiutil ditto shasum; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "missing required command: $command" >&2
    exit 1
  fi
done

version_at_least() {
  node -e '
    const parse = (value) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
    const [current, minimum] = process.argv.slice(1, 3).map(parse);
    for (let index = 0; index < Math.max(current.length, minimum.length); index += 1) {
      const left = current[index] ?? 0;
      const right = minimum[index] ?? 0;
      if (left !== right) process.exit(left > right ? 0 : 1);
    }
  ' "$1" "$2"
}

minimum_rustc="${DBX_MIN_RUSTC:-1.94.1}"
current_rustc="$(rustc --version | awk '{print $2}')"
if ! version_at_least "$current_rustc" "$minimum_rustc"; then
  if command -v rustup >/dev/null 2>&1 && [[ "${DBX_SKIP_RUST_UPDATE:-0}" != "1" ]]; then
    echo "rustc $current_rustc is older than $minimum_rustc; updating stable toolchain..."
    rustup update stable
    current_rustc="$(rustc --version | awk '{print $2}')"
  fi
  if ! version_at_least "$current_rustc" "$minimum_rustc"; then
    echo "rustc $current_rustc is too old; install rustc >= $minimum_rustc" >&2
    exit 1
  fi
fi

product_name="$(node -e 'console.log(require("./src-tauri/tauri.conf.json").productName)')"
version="$(node -e 'console.log(require("./src-tauri/tauri.conf.json").version)')"
target_triple="${DBX_TARGET:-}"
target_dir="${CARGO_TARGET_DIR:-$root_dir/target}"

if [[ -n "$target_triple" ]]; then
  bundle_root="$target_dir/$target_triple/release/bundle"
  case "$target_triple" in
    aarch64-*) arch_label="aarch64" ;;
    x86_64-*) arch_label="x64" ;;
    universal-*) arch_label="universal" ;;
    *) arch_label="$target_triple" ;;
  esac
else
  bundle_root="$target_dir/release/bundle"
  case "$(uname -m)" in
    arm64) arch_label="aarch64" ;;
    x86_64) arch_label="x64" ;;
    *) arch_label="$(uname -m)" ;;
  esac
fi

app_path="$bundle_root/macos/$product_name.app"
output_dir="${DBX_PACKAGE_OUTPUT_DIR:-$bundle_root/dmg}"
dmg_path="$output_dir/${product_name}_${version}_${arch_label}.dmg"
signing_identity="${APPLE_SIGNING_IDENTITY:-${DBX_CODESIGN_IDENTITY:-}}"
notary_profile="${DBX_NOTARY_PROFILE:-}"

if [[ -n "$notary_profile" && -z "$signing_identity" ]]; then
  echo "DBX_NOTARY_PROFILE requires APPLE_SIGNING_IDENTITY or DBX_CODESIGN_IDENTITY" >&2
  exit 1
fi

echo "DBX macOS package"
echo "  version: $version"
echo "  arch:    $arch_label"
echo "  app:     $app_path"
echo "  dmg:     $dmg_path"
echo

if [[ "$skip_build" -eq 0 ]]; then
  echo "Installing dependencies from the frozen lockfile..."
  pnpm install --frozen-lockfile

  build_args=(tauri build --bundles app --ci --no-sign)
  if [[ -n "$target_triple" ]]; then
    build_args+=(--target "$target_triple")
  fi

  echo "Building release app..."
  pnpm "${build_args[@]}"
else
  echo "Skipping the Tauri build; reusing the existing app."
fi

if [[ ! -d "$app_path" ]]; then
  echo "missing app bundle: $app_path" >&2
  exit 1
fi

if [[ -n "$signing_identity" ]]; then
  echo "Signing with: $signing_identity"
  codesign --force --deep --options runtime --timestamp \
    --entitlements "$root_dir/src-tauri/Entitlements.plist" \
    --sign "$signing_identity" "$app_path"
else
  echo "No Developer ID identity configured; applying an ad-hoc signature."
  codesign --force --deep --sign - "$app_path"
fi
codesign --verify --deep --strict --verbose=2 "$app_path"

mkdir -p "$output_dir"
stage_dir="$(mktemp -d "${TMPDIR:-/tmp}/dbx-dmg.XXXXXX")"
cleanup() {
  if [[ -n "${stage_dir:-}" && -d "$stage_dir" ]]; then
    rm -rf -- "$stage_dir"
  fi
}
trap cleanup EXIT

ditto "$app_path" "$stage_dir/$product_name.app"
ln -s /Applications "$stage_dir/Applications"

echo "Creating DMG..."
app_size_mb="$(du -sm "$app_path" | awk '{print $1}')"
image_size_mb=$((app_size_mb + 256))
hdiutil create \
  -volname "$product_name" \
  -srcfolder "$stage_dir" \
  -size "${image_size_mb}m" \
  -ov \
  -format UDZO \
  "$dmg_path"

if [[ -n "$signing_identity" ]]; then
  codesign --force --sign "$signing_identity" "$dmg_path"
fi

hdiutil verify "$dmg_path"

if [[ -n "$notary_profile" ]]; then
  echo "Submitting DMG for notarization..."
  xcrun notarytool submit "$dmg_path" --keychain-profile "$notary_profile" --wait
  xcrun stapler staple "$dmg_path"
fi

(cd "$output_dir" && shasum -a 256 "$(basename "$dmg_path")" >"$(basename "$dmg_path").sha256")

echo
echo "Package complete:"
echo "  app:    $app_path"
echo "  dmg:    $dmg_path"
echo "  sha256: $dmg_path.sha256"
cat "$dmg_path.sha256"
