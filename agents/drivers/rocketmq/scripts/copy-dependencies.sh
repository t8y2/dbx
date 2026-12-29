#!/usr/bin/env bash
set -euo pipefail

fixture=${1:?fixture directory is required}
maven=${MAVEN:-mvn}
args=(-B -ntp -e -f "$fixture/pom.xml"
  org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy-dependencies
  "-DoutputDirectory=$fixture/lib")

log=$(mktemp)
trap 'rm -f "$log"' EXIT
if "$maven" "${args[@]}" 2>&1 | tee "$log"; then
  exit 0
else
  status=$?
fi
if ! grep -Eiq 'https?://repo\.maven\.apache\.org([/:]|\)).*(status( code)?[ :]+429|429 Too Many Requests)' "$log"; then
  exit "$status"
fi

echo "Maven Central returned HTTP 429; retrying dependency resolution with its Google mirror." >&2
"$maven" -U -s "$(dirname "${BASH_SOURCE[0]}")/central-mirror.xml" "${args[@]}"
