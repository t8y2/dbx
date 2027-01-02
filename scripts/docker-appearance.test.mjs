import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Docker publishes only validated defaults without rewriting the source directory", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "dbx-web-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "static assets");
  mkdirSync(source);
  const index = readFileSync("apps/desktop/index.html", "utf8");
  writeFileSync(join(source, "index.html"), index);
  writeFileSync(join(source, "asset.js"), "asset");
  writeFileSync(join(root, "dbx-web"), '#!/bin/sh\nprintf "%s\\n" "$DBX_STATIC_DIR" "$DBX_DATA_DIR" "$1"\n', { mode: 0o700 });
  function run(defaults) {
    const env = { PATH: root + ":/usr/bin:/bin", TMPDIR: root, DBX_STATIC_DIR: source, DBX_DATA_DIR: join(root, "data"), ...defaults };
    const [dir, data, option] = execFileSync("sh", ["deploy/dbx-web-entrypoint.sh", "dbx-web", "--help"], { env, encoding: "utf8" }).trim().split("\n");
    assert.equal(data, env.DBX_DATA_DIR);
    assert.equal(option, "--help");
    assert.equal(readFileSync(join(dir, "asset.js"), "utf8"), "asset");
    return readFileSync(join(dir, "index.html"), "utf8");
  }
  assert.equal(run({}), index);
  const html = run({ DBX_WEB_THEME: "dark", DBX_WEB_LOCALE: "zh-CN" });
  assert.match(html, /data-dbx-default-locale="zh-CN"/);
  assert.match(html, /data-dbx-default-theme="dark"/);
  assert.equal(run({ DBX_WEB_THEME: 'dark" title="bad', DBX_WEB_LOCALE: "<bad>" }), index);
  assert.equal(readFileSync(join(source, "index.html"), "utf8"), index);
});

test("Docker forwards help flags to dbx-web and preserves command overrides", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "dbx-web-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "dbx-web"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const run = (...args) => execFileSync("sh", ["deploy/dbx-web-entrypoint.sh", ...args], { env: { PATH: root + ":/usr/bin:/bin" }, encoding: "utf8" });
  for (const flag of ["-h", "--help", "/help"]) {
    assert.equal(run(flag), flag + "\n");
    assert.equal(run("dbx-web", flag), flag + "\n");
  }
  assert.equal(run("sh", "-c", 'printf "%s" "$1"', "sh", "custom command"), "custom command");
});
