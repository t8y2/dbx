#!/usr/bin/env bash
# Purge exact URLs from Cloudflare's cache after a publisher updates a DBX
# metadata manifest. The "DBX metadata JSON edge cache" Cache Rule keeps these
# files for two hours; purging immediately after each publish ensures the new
# release, registry or changelog is visible without waiting for the TTL.
#
# Usage: purge-cloudflare-cache.sh <url> [<url> ...]
# Requires CLOUDFLARE_API_TOKEN (Zone: Cache Purge). CLOUDFLARE_ZONE_ID is used
# when present; otherwise the zone is resolved by name.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <url> [<url> ...]" >&2
  exit 2
fi
if [ "$#" -gt 30 ]; then
  echo "::error::Cloudflare accepts at most 30 URLs per single-file purge." >&2
  exit 2
fi
for url in "$@"; do
  if [[ "$url" != https://dl.dbxio.com/* ]]; then
    echo "::error::Refusing to purge a non-DBX URL: $url" >&2
    exit 2
  fi
done

: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
zone_id="${CLOUDFLARE_ZONE_ID:-}"
if [ -z "$zone_id" ]; then
  zone_id="$(curl -fsSL -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    "https://api.cloudflare.com/client/v4/zones?name=dbxio.com" \
    | jq -r '.result[0].id // empty')"
fi
if [ -z "$zone_id" ]; then
  echo "::error::Could not resolve the dbxio.com Cloudflare zone; set CLOUDFLARE_ZONE_ID." >&2
  exit 1
fi

payload="$(jq -cn --args '{files: $ARGS.positional}' "$@")"
response="$(curl -sS -X POST \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -H "Content-Type: application/json" \
  --data "$payload" \
  "https://api.cloudflare.com/client/v4/zones/${zone_id}/purge_cache")"
if ! jq -e '.success == true' <<<"$response" >/dev/null; then
  echo "::error::Cloudflare cache purge failed: $response" >&2
  exit 1
fi
echo "Purged Cloudflare cache for: $*"
