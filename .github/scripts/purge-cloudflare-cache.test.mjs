import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./purge-cloudflare-cache.sh", import.meta.url));
const registryUrl = "https://dl.dbxio.com/agents/agent-registry.json";

function withStubCurl(response) {
  const dir = mkdtempSync(join(tmpdir(), "purge-cache-test-"));
  const log = join(dir, "curl.args");
  const responseFile = join(dir, "response.json");
  const stub = join(dir, "curl");
  writeFileSync(
    stub,
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$@" > "${STUB_CURL_LOG}"',
      'cat "${STUB_CURL_RESPONSE}"',
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  writeFileSync(responseFile, JSON.stringify(response));
  return {
    dir,
    log,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      STUB_CURL_LOG: log,
      STUB_CURL_RESPONSE: responseFile,
    },
  };
}

test("purges the requested files in the dbxio.com zone", () => {
  const stub = withStubCurl({ success: true, errors: [], messages: [], result: { id: "zone" } });
  try {
    const env = { ...stub.env, CLOUDFLARE_API_TOKEN: "test-token", CLOUDFLARE_ZONE_ID: "zone-123" };
    const result = spawnSync(
      "bash",
      [scriptPath, registryUrl, "https://dl.dbxio.com/changelog/latest-en.json"],
      { env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);

    const args = readFileSync(stub.log, "utf8").trim().split("\n");
    assert.equal(args.at(-1), "https://api.cloudflare.com/client/v4/zones/zone-123/purge_cache");
    assert.ok(args.includes("Authorization: Bearer test-token"));
    assert.deepEqual(JSON.parse(args[args.indexOf("--data") + 1]), {
      files: [registryUrl, "https://dl.dbxio.com/changelog/latest-en.json"],
    });
  } finally {
    rmSync(stub.dir, { recursive: true, force: true });
  }
});

test("fails when Cloudflare rejects the purge", () => {
  const stub = withStubCurl({ success: false, errors: [{ message: "not authorized" }] });
  try {
    const env = { ...stub.env, CLOUDFLARE_API_TOKEN: "test-token", CLOUDFLARE_ZONE_ID: "zone-123" };
    const result = spawnSync("bash", [scriptPath, registryUrl], { env, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cloudflare cache purge failed/);
  } finally {
    rmSync(stub.dir, { recursive: true, force: true });
  }
});

test("rejects URLs outside dl.dbxio.com before calling Cloudflare", () => {
  const stub = withStubCurl({ success: true, errors: [], messages: [], result: { id: "zone" } });
  try {
    const env = { ...stub.env, CLOUDFLARE_API_TOKEN: "test-token", CLOUDFLARE_ZONE_ID: "zone-123" };
    const result = spawnSync("bash", [scriptPath, "https://example.com/agents/agent-registry.json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Refusing to purge a non-DBX URL/);
  } finally {
    rmSync(stub.dir, { recursive: true, force: true });
  }
});
