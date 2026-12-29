import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const publish = fileURLToPath(new URL("./publish-kylin.sh", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const beta = "0.6.84-beta.20261219.1";
const stable = "0.6.84";

function fixture(t, version, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "kylin-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const put = (name, value) => writeFileSync(join(cwd, name), value, { mode: 0o755 });
  for (const dir of ["feed", "dist", "channel"]) mkdirSync(join(cwd, dir));
  for (const arch of ["amd64", "arm64"]) {
    const name = `dbx-kylin_${version}_${arch}.deb`;
    put("dist/" + name, arch);
    put(`dist/SHA256SUMS-${arch === "arm64" ? "aarch64" : arch}.txt`, name + "\n");
    const manifest = (v) => JSON.stringify({ manifest: JSON.stringify({ version: v, sha256: "abc" }) });
    if (version === stable) put(`feed/latest-${arch}.json`, manifest(version));
    if (options[arch]) put(`channel/latest-${arch}.json`, manifest(options[arch]));
  }
  put("calls", "");
  put("gh", `#!/usr/bin/env bash
set -eu
echo "$*" >> calls
case "$2" in
  view) [[ "$3" == kylin-stable ]] || exit 1
        ls channel ;;
  download) mkdir -p previous; cp "channel/$7" previous/ ;;
  upload) [[ "$3" != "${options.fail || "none"}" ]] ;;
  create) [[ "$3" == kylin-* ]] ;;
  *) exit 1 ;;
esac
`);
  const result = spawnSync("bash", [publish, version, options.tag ?? "v" + version], {
    cwd, encoding: "utf8", env: { ...process.env, PATH: cwd + ":" + process.env.PATH,
      SOURCE_REF: "0123456789abcdef", GITHUB_REPOSITORY: "test/dbx" },
  });
  const calls = readFileSync(join(cwd, "calls"), "utf8");
  assert.equal(result.status, options.error ? 1 : 0, result.stderr + calls);
  return calls.trim().split("\n").filter(Boolean);
}

test("the shell and package use the full prepared beta version and reject beta revision tags", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "kylin-version-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "compat/kylin"), { recursive: true });
  const script = "compat/kylin/version.sh";
  copyFileSync(join(root, script), join(cwd, script));
  const resolve = (ref) => spawnSync("bash", [script], {
    cwd, encoding: "utf8", env: { ...process.env, GITHUB_REF: ref },
  });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: beta }, null, 2));
  assert.equal(resolve("refs/tags/v" + beta).stdout.trim(), beta);
  assert.notEqual(resolve("refs/tags/kylin-v" + beta).status, 0);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: stable }, null, 2));
  assert.equal(resolve("refs/tags/v" + beta).stdout.trim(), stable);
});

test("daily betas and both stable paths use the reusable build with the intended source", () => {
  const workflow = (name) => readFileSync(join(root, ".github/workflows", name + ".yml"), "utf8");
  const release = workflow("release").split("  kylin-beta:")[1].split("\n\n")[0];
  assert.match(release, /contains\(inputs.release_tag \|\| github.ref_name, '-beta\.'\)/);
  assert.match(release, /uses: .*kylin-compat.yml/);
  assert.doesNotMatch(release, /secrets/);
  const promotion = workflow("publish-packages").split("  kylin-stable:")[1].split("\n\n")[0];
  assert.match(promotion, /!cancelled\(\) && needs.promote-release.result == 'success'/);
  assert.doesNotMatch(promotion, /is_beta/);
  assert.match(promotion, /uses: .*kylin-compat.yml/);
  assert.match(promotion, /release_tag: .*outputs.stable_tag/);
  assert.match(promotion, /source_ref: .*outputs.source_sha/);
});

test("beta only attaches two DEBs to the beta Release", (t) => {
  const calls = fixture(t, beta);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].startsWith("release upload v" + beta + " "));
  assert.doesNotMatch(calls[0], /SHA256SUMS|\.txt/);
  for (const suffix of ["amd64.deb", "arm64.deb"]) {
    assert.ok(calls[0].includes("dist/dbx-kylin_" + beta + "_" + suffix));
  }
});

test("stable uploads both copies before updating the signed channel", (t) => {
  const uploads = fixture(t, stable).filter((line) => line.startsWith("release upload"));
  for (const upload of uploads) assert.doesNotMatch(upload, /SHA256SUMS|\.txt/);
  assert.deepEqual(uploads.map((line) => line.split(" ")[2]), ["v0.6.84", "kylin-v0.6.84", "kylin-stable"]);
  assert.match(uploads[0], /0\.6\.84_amd64.deb .*0\.6\.84_arm64.deb/);
  assert.match(uploads[2], /latest-amd64.json feed\/latest-arm64.json/);
  assert.ok(!fixture(t, stable, { tag: "" }).some((line) => line.startsWith("release upload v")));
});

test("a failed upload or mismatched tag cannot advance the feed", (t) => {
  for (const fail of ["v0.6.84", "kylin-v0.6.84"]) {
    assert.ok(!fixture(t, stable, { fail, error: true }).some((line) => line.startsWith("release upload kylin-stable")));
  }
  assert.deepEqual(fixture(t, stable, { tag: "v" + beta, error: true }), []);
});

test("retries repair only missing architectures without rolling the channel back", (t) => {
  for (const arm64 of [stable, "0.6.85"]) {
    assert.ok(!fixture(t, stable, { amd64: stable, arm64 }).some((line) => line.startsWith("release upload")));
  }
  const calls = fixture(t, stable, { amd64: stable });
  assert.ok(calls.at(-1).startsWith("release upload kylin-stable feed/latest-arm64.json"));
  assert.ok(!calls.some((line) => line.includes("_amd64.deb")));
});
