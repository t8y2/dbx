#!/usr/bin/env bash
# Only for the disposable Debian 11 build and smoke-test containers.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# Keep signature and package hash verification. Only the frozen archive
# indices may be past their Valid-Until date.
cat > /tmp/dbx-bullseye.list <<'SOURCES'
deb [check-valid-until=no] http://archive.debian.org/debian bullseye main
deb [check-valid-until=no] http://archive.debian.org/debian-security bullseye-security main
SOURCES
apt_options=(
  -o Dir::Etc::sourcelist=/tmp/dbx-bullseye.list
  -o Dir::Etc::sourceparts=-
  -o Acquire::Retries=5
)
apt-get "${apt_options[@]}" update --error-on=any
apt-get "${apt_options[@]}" install -y --no-install-recommends "$@"
rm -rf /var/lib/apt/lists/*
