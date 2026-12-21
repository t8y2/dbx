#!/usr/bin/env bash
# Called after both architecture jobs pass. Never create or promote an app Release here.
set -euo pipefail
version=${1:?expected package version}
tag=${2:-}
repo=${GITHUB_REPOSITORY:?}
if [[ -n $tag && $tag != "v$version" ]]; then
  echo "Kylin package version does not match $tag" >&2
  exit 1
fi

# Beta and stable assets can coexist after promotion. Keep their checksums distinct.
sums="dist/dbx-kylin_${version}_SHA256SUMS.txt"
assets=("dist/dbx-kylin_${version}_amd64.deb" "dist/dbx-kylin_${version}_arm64.deb")
for asset in "${assets[@]}"; do test -s "$asset"; done

if [[ $version == *-beta.* ]]; then
  cat dist/SHA256SUMS-amd64.txt dist/SHA256SUMS-aarch64.txt > "$sums"
  gh release upload "${tag:?missing beta tag}" "${assets[@]}" "$sums" --repo "$repo" --clobber
  exit 0
fi

# The website and installed clients resolve signed versions through kylin-v*.
# Keep that copy byte-identical to the main Release. Never replace a package
# that a published manifest already references, even on a workflow rerun.
mirror="kylin-v$version"
for arch in amd64 arm64; do test -s "feed/latest-$arch.json"; done
sha=${SOURCE_REF:?expected source commit}
if ! gh release view kylin-stable --repo "$repo" >/dev/null 2>&1; then
  gh release create kylin-stable --repo "$repo" --target "$sha" --latest=false \
    --title "DBX 信创版更新清单" --notes "Signed stable DEB manifests"
fi

# A retry can encounter an empty channel or one updated architecture. Leave
# already published files untouched, including when the rebuild differs.
names=$(gh release view kylin-stable --repo "$repo" --json assets --jq '.assets[].name')
pending=()
feeds=()
: > "$sums"
for arch in amd64 arm64; do
  file="latest-$arch.json"
  if grep -Fxq "$file" <<<"$names"; then
    gh release download kylin-stable --repo "$repo" --pattern "$file" --dir previous --clobber
    old=$(jq -er '.manifest | fromjson | .version' "previous/$file")
    if dpkg --compare-versions "$version" lt "$old"; then
      echo "Skipping older Kylin release $version (current $old)"
      exit 0
    fi
    if [[ $version == "$old" ]]; then
      # A partially published release needs the original checksums.
      digest=$(jq -er '.manifest | fromjson | .sha256' "previous/$file")
      printf '%s  dbx-kylin_%s_%s.deb\n' "$digest" "$version" "$arch" >> "$sums"
      continue
    fi
  fi
  asset="dist/dbx-kylin_${version}_${arch}.deb"
  pending+=("$asset")
  feeds+=("feed/$file")
  (cd dist && sha256sum "${asset##*/}") >> "$sums"
done
if [[ ${#pending[@]} == 0 ]]; then
  echo "Kylin $version is already published"
  exit 0
fi
pending+=("$sums")
if [[ -n $tag ]]; then
  gh release upload "$tag" "${pending[@]}" --repo "$repo" --clobber
fi
if ! gh release view "$mirror" --repo "$repo" >/dev/null 2>&1; then
  gh release create "$mirror" --repo "$repo" --target "$sha" --latest=false \
    --title "DBX 麒麟/UOS 兼容包 $mirror" \
    --notes "GTK3 + WebKitGTK 4.0 兼容构建（glibc 2.28 基线），包含 amd64 / arm64 DEB 和 SHA256 校验文件。"
fi
gh release upload "$mirror" "${pending[@]}" --repo "$repo" --clobber
gh release upload kylin-stable "${feeds[@]}" --repo "$repo" --clobber
