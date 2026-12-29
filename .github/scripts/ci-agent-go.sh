#!/usr/bin/env bash
set -euo pipefail

driver="${1:?driver is required}"
binary="${2:?binary name is required}"
race="${3:?race mode is required}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root/agents/drivers/$driver"
if [ "$driver" = xugu ]; then export GONOSUMDB=gitee.com/XuguDB/go-xugu-driver; fi

# A stalled proxy can consume the whole CNB shard before RocketMQ starts.
# Warm the cache with a bounded request, retaining Go's checksum checks.
if [[ "$driver" == rocketmq && -n "${CNB_BUILD_ID:-}" && "${GOPROXY:-}" == 'https://goproxy.io|https://goproxy.cn,direct' ]]; then
  if timeout -k 10s 180s go list -mod=readonly -deps -test ./... >/dev/null; then
    :
  else
    status=$?
    if [[ "$status" != 124 ]]; then exit "$status"; fi
    echo "RocketMQ dependency download timed out; trying the secondary Go proxy first" >&2
    export GOPROXY='https://goproxy.cn|https://goproxy.io,direct'
  fi
fi

if [ "$race" = true ]; then go test -race ./...; else go test ./...; fi
if [ "$driver" = zookeeper ]; then
  for target in darwin/arm64 darwin/amd64 linux/arm64 linux/amd64 windows/arm64 windows/amd64; do
    IFS=/ read -r goos goarch <<< "$target"
    output="/tmp/dbx-agent-zookeeper-${goos}-${goarch}"
    [ "$goos" = windows ] && output="${output}.exe"
    CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath -ldflags="-s -w" -o "$output" .
  done
else
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "/tmp/dbx-agent-${binary}-linux-x64" .
fi
