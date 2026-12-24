import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const shell = new URL("../../compat/kylin/", import.meta.url);
const base = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url))).version;
const version = (ref) => execFileSync("bash", [fileURLToPath(new URL("version.sh", shell))], {
  env: { ...process.env, GITHUB_REF: ref }, stdio: "pipe", encoding: "utf8",
}).trim();

test("stable releases follow main and accept only matching numeric revisions", () => {
  assert.equal(version("refs/heads/main"), base);
  assert.equal(version("refs/tags/kylin-v" + base), base);
  assert.equal(version("refs/tags/kylin-v" + base + "-10"), base + "-10");
  for (const suffix of ["-0", "-001", "-r99", "-1.0", "-beta", "/bad"]) {
    assert.throws(() => version("refs/tags/kylin-v" + base + suffix));
  }
  assert.throws(() => version("refs/tags/kylin-v0.0.0"));
});

test("update bridge correlates overlapping requests and rejects authorization failures", async () => {
  const sent = [];
  const window = { webkit: { messageHandlers: { dbxUpdate: { postMessage: (data) => sent.push(JSON.parse(data)) } } } };
  vm.runInNewContext(readFileSync(new URL("shell/src/update_bridge.js", shell), "utf8"), { window, crypto: webcrypto })("test-token");
  const first = window.__DBX_DEB_UPDATE__("check");
  const second = window.__DBX_DEB_UPDATE__("install", { version: base, cache: "sample" });
  assert.equal(sent[0].token, "test-token");
  assert.notEqual(sent[0].id, sent[1].id);
  window.__dbxUpdateReply(sent[1].id, null, "cancelled");
  await assert.rejects(second, /cancelled/);
  window.__dbxUpdateReply(sent[1].id, "ignored", null);
  window.__dbxUpdateReply(sent[0].id, base, null);
  assert.equal(await first, base);
});
