import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const jdbcBinDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../plugins/jdbc/bin");
const windowsOnly = process.platform !== "win32" && "the .bat launchers only run on Windows";

function runLauncherWithPath(launcher, pathEntries) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|java_home|dbx_java_bin)$/i.test(key)));
  env.PATH = pathEntries.join(path.delimiter);
  return spawnSync("cmd.exe", ["/d", "/c", path.join(jdbcBinDir, launcher)], { env, encoding: "utf8", timeout: 30_000 });
}

for (const launcher of ["dbx-jdbc-plugin.bat", "dbx-maven-resolver.bat"]) {
  test(`${launcher} reports a missing Java runtime when the java on PATH cannot start`, { skip: windowsOnly }, () => {
    const root = mkdtempSync(path.join(tmpdir(), "dbx-jdbc-launcher-"));
    try {
      // A java.exe that `where java` finds but that fails `java -version`, like the
      // leftover of an uninstalled Java (e.g. Oracle's javapath links) on PATH.
      // where.exe is used because it is on every Windows install and exits non-zero here.
      const system32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
      const brokenJavaDir = path.join(root, "broken-java");
      mkdirSync(brokenJavaDir);
      copyFileSync(path.join(system32, "where.exe"), path.join(brokenJavaDir, "java.exe"));

      const result = runLauncherWithPath(launcher, [brokenJavaDir, system32]);

      assert.equal(result.error, undefined);
      assert.equal(result.status, 127, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.match(result.stderr, /Java runtime not found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
