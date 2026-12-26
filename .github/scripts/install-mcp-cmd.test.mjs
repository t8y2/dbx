import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const source = readFileSync(new URL("../../docs/public/install-mcp.cmd", import.meta.url), "utf8");
const asset = "dbx-mcp-win32-x64.zip";

test("CMD installation is standalone and uses the native MCP release", () => {
  assert.doesNotMatch(source, /(^|[^\r])\n/);
  assert.doesNotMatch(source, /powershell|pwsh|\.ps1\b|\b(?:node|npm|npx|setx|mshta|cscript|wscript)\b/i);
  assert.match(source, /https:\/\/github\.com\/t8y2\/dbx\/releases\/download\/packages-v/);
  assert.ok(source.includes(asset));
  assert.match(source, /certutil\.exe/i);
  assert.match(source, /SHA256SUMS/);
});

test("Windows CMD installer with offline release fixtures", { skip: process.platform !== "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dbx-cmd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "DBX 中文 & (Test!) ^ %PATH%");
  const work = join(root, "脚本 & (CMD!) ^ %TEMP%");
  mkdirSync(work);
  const bin = join(home, ".dbx", "bin");
  const exe = join(bin, "dbx-mcp.exe");
  const marker = join(bin, ".dbx-mcp-version");
  mkdirSync(home);

  function run(program, args) {
    const result = spawnSync(program, args, { cwd: root, encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  }
  // Replace only the download step. Keep real Windows tar, certutil, PE
  // version probes and moves without adding a test URL to the public script.
  const script = source.replace(/^"%sys%\\curl\.exe".*$/im, 'copy /y "%FIXTURES%\\%~1" "%~1" >nul');
  assert.notEqual(script, source);
  writeFileSync(join(work, "install.cmd"), script);
  writeFileSync(join(work, "utf8.cmd"), "@echo off\r\nchcp 65001 >nul\r\ninstall.cmd %1\r\n");
  writeFileSync(
    join(root, "fixture.rs"),
    `
    fn main() {
        if std::env::args().nth(1).as_deref() == Some("--hold") {
            use std::os::windows::fs::OpenOptionsExt;
            // Permit reading the marker but prevent renaming or overwriting it.
            let _lock = std::env::args_os().nth(2).map(|path| {
                std::fs::OpenOptions::new().read(true).share_mode(1).open(path).unwrap()
            });
            println!("ready");
            std::thread::sleep(std::time::Duration::from_secs(45));
            return;
        }
        assert_eq!(std::env::args().nth(1).as_deref(), Some("--version"));
        if std::env::var_os("LEGACY").is_some() { std::process::exit(1); }
        if std::env::var_os("EXTRA_OUTPUT").is_some() { println!("unexpected"); }
        println!("dbx-mcp {}", env!("VERSION"));
    }
  `,
  );
  function release(version, extra = false) {
    const build = spawnSync("rustc", ["fixture.rs", "-o", "dbx-mcp.exe"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, VERSION: version },
    });
    assert.equal(build.status, 0, build.stderr);
    run(join(process.env.SystemRoot, "System32", "tar.exe"), ["-acf", asset, "dbx-mcp.exe", ...(extra ? ["fixture.rs"] : [])]);
    const digest = createHash("sha256")
      .update(readFileSync(join(root, asset)))
      .digest("hex");
    const line = digest + "  " + asset + "\n";
    writeFileSync(join(root, "SHA256SUMS"), line);
    return line;
  }

  function install(target, success, env = {}, wow64 = false, utf8 = false) {
    const cmd = join(process.env.SystemRoot, wow64 ? "SysWOW64" : "System32", "cmd.exe");
    const result = spawnSync(cmd, ["/d", "/v:on", "/c", utf8 ? "utf8.cmd" : "install.cmd", target], {
      cwd: work,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, USERPROFILE: home, FIXTURES: root, ...env },
    });
    assert.equal(result.status, success ? 0 : 1, result.error?.message ?? result.stdout + result.stderr);
    if (existsSync(bin) && !env.LOCK_HELD)
      assert.deepEqual(
        readdirSync(bin).filter((name) => name.startsWith(".dbx-mcp-install.")),
        [],
      );
  }

  release("0.4.9");
  for (const bad of ["0.4.1000000", "latest", "0.4", "0.04.1", "0.4.1.1", "0.4.1-beta"]) install(bad, false);
  install("0.4.9", false, { PROCESSOR_ARCHITECTURE: "ARM64", PROCESSOR_ARCHITEW6432: "" });
  assert.ok(!existsSync(exe));
  // Run the entire install through 32-bit CMD on an x64 Windows host.
  install("0.4.9", true, {}, true);
  const original = readFileSync(exe);
  assert.equal(readFileSync(marker, "utf8").trim(), "0.4.9");
  rmSync(join(root, "SHA256SUMS"));
  // The PowerShell installer writes UTF-8 without a BOM and with one LF.
  // No checksums are available here: a spurious upgrade cannot silently pass.
  const cmdMarker = readFileSync(marker);
  const sibling = join(bin, "keep.txt");
  writeFileSync(sibling, "user-owned");
  writeFileSync(marker, "0.4.9\n");
  install("0.4.9", true, { LEGACY: "1" });
  install("0.4.8", true, { LEGACY: "1" });
  assert.deepEqual(readFileSync(exe), original);
  assert.deepEqual(readFileSync(marker), Buffer.from("0.4.9\n"));
  // A stale marker must not override a working executable's version.
  writeFileSync(marker, "0.4.7\n");
  install("0.4.9", true);
  assert.deepEqual(readFileSync(exe), original);
  assert.equal(readFileSync(marker, "utf8"), "0.4.7\n");
  writeFileSync(marker, cmdMarker);
  install("0.4.9", true);
  install("0.4.8", true, { LEGACY: "1" });
  install("0.4.10", false);
  assert.deepEqual(readFileSync(exe), original);
  release("0.4.10", true);
  install("0.4.10", false);
  const line = release("0.4.10");
  const archive = readFileSync(join(root, asset));
  writeFileSync(join(root, asset), archive.subarray(0, 128));
  install("0.4.10", false);
  assert.deepEqual(readFileSync(exe), original);
  assert.equal(readFileSync(marker, "utf8").trim(), "0.4.9");
  writeFileSync(join(root, asset), archive);
  install("0.4.11", false);
  install("0.4.10", false, { EXTRA_OUTPUT: "1" });
  assert.deepEqual(readFileSync(exe), original);
  for (const invalid of [line.repeat(2), line + line.replace("  ", " *"), line.slice(1), line.replace(asset, "other.zip"), "0".repeat(64) + line.slice(64)]) {
    writeFileSync(join(root, "SHA256SUMS"), invalid);
    install("0.4.10", false);
    assert.deepEqual(readFileSync(exe), original);
    assert.equal(readFileSync(marker, "utf8").trim(), "0.4.9");
  }
  writeFileSync(join(root, "SHA256SUMS"), line.replace("  ", " *").replace("\n", "\r\n"));
  // Lock each destination separately. The marker-only holder must run from
  // outside the installation so it doesn't also lock the old executable.
  async function whileLocked(program, args, check) {
    const active = spawn(program, ["--hold", ...args], { cwd: root });
    try {
      await once(active.stdout, "data", { signal: AbortSignal.timeout(5000) });
      check();
    } finally {
      if (active.exitCode === null) {
        const exited = once(active, "exit");
        active.kill();
        await exited;
      }
    }
  }
  const fixture = join(root, "dbx-mcp.exe");
  const oldMarker = readFileSync(marker);
  const lock = join(bin, ".dbx-mcp-install.lock");
  writeFileSync(lock, "");
  await whileLocked(fixture, [lock], () => install("0.4.10", false, { LOCK_HELD: "1" }));
  assert.deepEqual(readFileSync(exe), original);
  assert.deepEqual(readFileSync(marker), oldMarker);
  assert.deepEqual(
    readdirSync(bin).filter((name) => name.startsWith(".dbx-mcp-install.")),
    [".dbx-mcp-install.lock"],
  );
  rmSync(lock);
  writeFileSync(marker, "0.4.8\r\n0.4.9\r\n");
  install("0.4.10", false, { LEGACY: "1" });
  assert.deepEqual(readFileSync(exe), original);
  writeFileSync(marker, oldMarker);
  await whileLocked(fixture, [marker], () => install("0.4.10", false));
  assert.deepEqual(readFileSync(exe), original);
  assert.deepEqual(readFileSync(marker), oldMarker);
  install("0.4.9", true, { LEGACY: "1" });
  await whileLocked(exe, [], () => install("0.4.10", false));
  assert.deepEqual(readFileSync(exe), original);
  assert.deepEqual(readFileSync(marker), oldMarker);
  rmSync(marker);
  await whileLocked(exe, [], () => install("0.4.10", false));
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readFileSync(exe), original);
  install("0.4.10", true, {}, false, true);
  assert.deepEqual(readFileSync(exe), readFileSync(join(root, "dbx-mcp.exe")));
  assert.equal(readFileSync(sibling, "utf8"), "user-owned");
  assert.equal(readFileSync(marker, "utf8").trim(), "0.4.10");
});
