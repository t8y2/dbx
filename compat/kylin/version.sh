#!/usr/bin/env bash
# The DEB revision is optional and never changes the upstream DBX version.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
base=$(sed -n 's/^  "version": "\([^"]*\)",*$/\1/p' "$root/package.json" | head -1)
version=$base
if [[ ${GITHUB_REF:-} == refs/tags/kylin-v* ]]; then
  version=${GITHUB_REF#refs/tags/kylin-v}
elif [[ $base =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]{8}\.[0-9]+$ ]]; then
  # set-release-version.mjs wrote the full app tag into this build checkout.
  echo "$base"
  exit 0
fi
if [[ ! $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[1-9][0-9]*)?$ || ${version%%-*} != "$base" ]]; then
  echo "Expected kylin-v$base or kylin-v$base-N" >&2
  exit 1
fi
echo "$version"
