import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { evaluateAgentVersionBump, resolveAgentReleaseBaseline, shouldBuildAgentJre } from "./bump-agent-versions.mjs";

const moduleExists = (path) => path === "agents/drivers/duckdb";

test("keeps the manually registered first DuckDB driver version", () => {
  const result = evaluateAgentVersionBump({
    versions: { duckdb: "0.1.0" },
    prevVersions: {},
    changedFiles: ["agents/versions.json", "agents/drivers/duckdb/src/main.rs"],
    moduleExists,
    readModuleFile: () => "",
  });

  assert.equal(result.versions.duckdb, "0.1.0");
  assert.equal(result.changed, false);
  assert.match(result.logs.join("\n"), /new module version kept at 0\.1\.0/);
});

test("bumps DuckDB after its initial release", () => {
  const result = evaluateAgentVersionBump({
    versions: { duckdb: "0.1.0" },
    changedFiles: ["agents/drivers/duckdb/src/main.rs"],
    moduleExists,
    readModuleFile: () => "",
  });

  assert.equal(result.versions.duckdb, "0.1.1");
});

test("bumps the SQLite SSH worker from its crate path", () => {
  const result = evaluateAgentVersionBump({
    versions: { "sqlite-worker": "0.1.0" },
    changedFiles: ["crates/dbx-sqlite-worker/src/runtime.rs"],
    moduleExists: (path) => path === "crates/dbx-sqlite-worker",
    readModuleFile: () => "",
  });

  assert.equal(result.versions["sqlite-worker"], "0.1.1");
  assert.deepEqual(result.changedModules, ["sqlite-worker"]);
  assert.deepEqual(result.javaModules, []);
  assert.deepEqual(result.nativeModules, ["sqlite-worker"]);
});

test("bumps both Oracle variants when their shared module changes", () => {
  // `oracle` and `oracle-oci` are built from the same `oracle-go` module (with
  // and without the `oci` build tag), so a change there must rebuild and
  // re-release both artifacts — otherwise the `oci` variant silently keeps a
  // stale version and `reuse-previous-assets` re-publishes the old binary.
  const result = evaluateAgentVersionBump({
    versions: { oracle: "0.1.66", "oracle-oci": "0.1.0" },
    changedFiles: ["agents/drivers/oracle-go/oci.go"],
    moduleExists: (path) => path === "agents/drivers/oracle-go",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.oracle, "0.1.67");
  assert.equal(result.versions["oracle-oci"], "0.1.1");
  assert.deepEqual(result.changedModules.sort(), ["oracle", "oracle-oci"]);
  assert.deepEqual(result.nativeModules.sort(), ["oracle", "oracle-oci"]);
});

test("keeps a manually versioned Oracle OCI release without touching the thin variant", () => {
  const result = evaluateAgentVersionBump({
    versions: { oracle: "0.1.66", "oracle-oci": "0.1.0" },
    prevVersions: { oracle: "0.1.66" },
    changedFiles: ["agents/versions.json"],
    moduleExists: (path) => path === "agents/drivers/oracle-go",
    readModuleFile: () => "",
  });

  assert.equal(result.versions["oracle-oci"], "0.1.0");
  assert.equal(result.versions.oracle, "0.1.66");
  assert.deepEqual(result.changedModules, ["oracle-oci"]);
});

test("classifies TDengine Rust changes as native-only", () => {
  const result = evaluateAgentVersionBump({
    versions: { tdengine: "0.1.39" },
    changedFiles: ["agents/drivers/tdengine/src/driver.rs"],
    moduleExists: (path) => path === "agents/drivers/tdengine",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.tdengine, "0.1.40");
  assert.deepEqual(result.changedModules, ["tdengine"]);
  assert.deepEqual(result.javaModules, []);
  assert.deepEqual(result.nativeModules, ["tdengine"]);
});

test("bumps the native RabbitMQ agent from its Go directory", () => {
  const result = evaluateAgentVersionBump({
    versions: { rabbitmq: "0.1.0" },
    changedFiles: ["agents/drivers/rabbitmq/main.go"],
    moduleExists: (path) => path === "agents/drivers/rabbitmq",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.rabbitmq, "0.1.1");
});

test("bumps the native RocketMQ agent from its Go directory", () => {
  const result = evaluateAgentVersionBump({
    versions: { rocketmq: "0.1.0" },
    changedFiles: ["agents/drivers/rocketmq/main.go"],
    moduleExists: (path) => path === "agents/drivers/rocketmq",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.rocketmq, "0.1.1");
  assert.deepEqual(result.nativeModules, ["rocketmq"]);
});

test("bumps ZooKeeper from native and shared SASL source directories", () => {
  for (const changedFile of ["agents/drivers/zookeeper/main.go", "agents/go-common/gosasl/sasl.go", "agents/go-common/go-gssapi/krb5/krb5.go"]) {
    const result = evaluateAgentVersionBump({
      versions: { zookeeper: "0.1.0" },
      changedFiles: [changedFile],
      moduleExists: (path) => path === "agents/drivers/zookeeper",
      readModuleFile: () => "",
    });

    assert.equal(result.versions.zookeeper, "0.1.1");
    assert.deepEqual(result.javaModules, []);
    assert.deepEqual(result.nativeModules, ["zookeeper"]);
  }
});

test("bumps the native Vastbase agent from its independent Go directory", () => {
  const result = evaluateAgentVersionBump({
    versions: { vastbase: "0.1.37" },
    changedFiles: ["agents/drivers/vastbase-go/main.go"],
    moduleExists: (path) => path === "agents/drivers/vastbase-go",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.vastbase, "0.1.38");
  assert.deepEqual(result.nativeModules, ["vastbase"]);
});

test("bumps Cassandra from its native Go source directory", () => {
  const result = evaluateAgentVersionBump({
    versions: { cassandra: "0.1.37" },
    changedFiles: ["agents/drivers/cassandra-go/main.go"],
    moduleExists: (path) => path === "agents/drivers/cassandra-go",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.cassandra, "0.1.38");
  assert.deepEqual(result.nativeModules, ["cassandra"]);
});

test("bumps Hive from native and shared Kerberos source directories", () => {
  for (const changedFile of ["agents/drivers/hive-go/main.go", "agents/go-common/gohive/driver.go", "agents/go-common/gosasl/gssapi.go", "agents/go-common/go-gssapi/krb5/krb5.go"]) {
    const result = evaluateAgentVersionBump({
      versions: { hive: "0.1.43" },
      changedFiles: [changedFile],
      moduleExists: (path) => path === "agents/drivers/hive-go",
      readModuleFile: () => "",
    });

    assert.equal(result.versions.hive, "0.1.44");
    assert.deepEqual(result.javaModules, []);
    assert.deepEqual(result.nativeModules, ["hive"]);
  }
});

test("bumps Neo4j from its native Go source directory", () => {
  const result = evaluateAgentVersionBump({
    versions: { neo4j: "0.1.39" },
    changedFiles: ["agents/drivers/neo4j-go/main.go"],
    moduleExists: (path) => path === "agents/drivers/neo4j-go",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.neo4j, "0.1.40");
  assert.deepEqual(result.javaModules, []);
  assert.deepEqual(result.nativeModules, ["neo4j"]);
});

test("bumps IoTDB from its native Go source directory", () => {
  const result = evaluateAgentVersionBump({
    versions: { iotdb: "0.1.30" },
    changedFiles: ["agents/drivers/iotdb/main.go"],
    moduleExists: (path) => path === "agents/drivers/iotdb",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.iotdb, "0.1.31");
  assert.deepEqual(result.javaModules, []);
  assert.deepEqual(result.nativeModules, ["iotdb"]);
});

test("rebuilds native modules when shared native packaging changes", () => {
  const existing = new Set(["agents/drivers/access", "agents/drivers/access/build.gradle", "agents/drivers/duckdb", "agents/drivers/neo4j-go"]);
  const result = evaluateAgentVersionBump({
    versions: { access: "0.1.37", duckdb: "0.1.3", neo4j: "0.1.40" },
    changedFiles: ["agents/scripts/version_agent_artifacts.py"],
    moduleExists: (path) => existing.has(path),
    readModuleFile: () => "implementation project(':common')",
  });

  assert.equal(result.versions.access, "0.1.37");
  assert.equal(result.versions.duckdb, "0.1.4");
  assert.equal(result.versions.neo4j, "0.1.41");
  assert.deepEqual(result.nativeModules, ["duckdb", "neo4j"]);
  assert.deepEqual(result.reusedModules, ["access"]);
});

test("builds a manually versioned module even without runtime file changes", () => {
  const result = evaluateAgentVersionBump({
    versions: { duckdb: "0.1.1" },
    prevVersions: { duckdb: "0.1.0" },
    changedFiles: ["agents/versions.json"],
    moduleExists,
    readModuleFile: () => "",
  });

  assert.deepEqual(result.changedModules, ["duckdb"]);
  assert.deepEqual(result.nativeModules, ["duckdb"]);
  assert.deepEqual(result.reusedModules, []);
  assert.equal(result.versions.duckdb, "0.1.1");
});

test("bumps DuckDB when its Cargo target configuration changes", () => {
  const result = evaluateAgentVersionBump({
    versions: { duckdb: "0.1.2" },
    changedFiles: ["agents/drivers/duckdb/.cargo/config.toml"],
    moduleExists: (path) => path === "agents/drivers/duckdb",
    readModuleFile: () => "",
  });

  assert.equal(result.versions.duckdb, "0.1.3");
  assert.deepEqual(result.nativeModules, ["duckdb"]);
});

test("builds only common-dependent Java modules for a shared runtime change", () => {
  const existing = new Set(["agents/drivers/access", "agents/drivers/access/build.gradle", "agents/drivers/mongodb", "agents/drivers/mongodb/build.gradle"]);
  const result = evaluateAgentVersionBump({
    versions: { access: "0.1.0", mongodb: "0.1.0" },
    changedFiles: ["agents/common/src/main/java/com/dbx/Agent.java"],
    legacyStandaloneModules: new Set(["mongodb"]),
    moduleExists: (path) => existing.has(path),
    readModuleFile: () => "",
  });

  assert.deepEqual(result.changedModules, ["access"]);
  assert.deepEqual(result.javaModules, ["access"]);
  assert.deepEqual(result.reusedModules, ["mongodb"]);
  assert.equal(result.versions.access, "0.1.1");
  assert.equal(result.versions.mongodb, "0.1.0");
});

test("rebuilds JREs only for the first migration or release recipe changes", () => {
  assert.equal(shouldBuildAgentJre(["agents/drivers/access/src/main/java/Agent.java"]), false);
  assert.equal(shouldBuildAgentJre([".github/workflows/agents-release.yml"]), true);
  assert.equal(shouldBuildAgentJre([], true), true);
  assert.equal(shouldBuildAgentJre([], false, true), true);
});

test("rebuilds every module at its current version when the previous release is missing", () => {
  const existing = new Set(["agents/drivers/access", "agents/drivers/access/build.gradle", "agents/drivers/duckdb", "agents/drivers/duckdb/Cargo.toml"]);
  const result = evaluateAgentVersionBump({
    versions: { access: "0.1.37", duckdb: "0.1.47" },
    prevVersions: { access: "0.1.37", duckdb: "0.1.47" },
    changedFiles: [".github/workflows/agents-release.yml"],
    previousReleaseMissing: true,
    moduleExists: (path) => existing.has(path),
    readModuleFile: () => "implementation project(':common')",
  });

  assert.equal(result.changed, false);
  assert.deepEqual(result.versions, { access: "0.1.37", duckdb: "0.1.47" });
  assert.deepEqual(result.javaModules, ["access"]);
  assert.deepEqual(result.nativeModules, ["duckdb"]);
  assert.deepEqual(result.reusedModules, []);
});

test("uses the first post-tag version sync as the effective release baseline", () => {
  const repository = createRepository({ kingbase: "0.1.0" });
  git(repository, ["tag", "agents-v0.2.72"]);

  writeVersions(repository, { kingbase: "0.1.1" });
  commitAll(repository, "chore: bump module versions [skip ci]");
  const syncCommit = git(repository, ["rev-parse", "HEAD"]);

  writeFileSync(join(repository, "agents/drivers/kingbase-go/kingbase_metadata.go"), "package main\n\nconst fixed = true\n");
  commitAll(repository, "fix(kingbase): export primary key columns");

  const baseline = resolveAgentReleaseBaseline({
    prevTag: "agents-v0.2.72",
    gitOutput: (args) => git(repository, args),
  });

  assert.equal(baseline.versionsRef, syncCommit);
  assert.deepEqual(baseline.versions, { kingbase: "0.1.1" });
  assert.deepEqual(baseline.changedFiles, ["agents/drivers/kingbase-go/kingbase_metadata.go"]);

  const result = evaluateAgentVersionBump({
    versions: { kingbase: "0.1.1" },
    prevVersions: baseline.versions,
    changedFiles: baseline.changedFiles,
    moduleExists: (path) => path === "agents/drivers/kingbase-go",
    readModuleFile: () => "",
  });
  assert.equal(result.versions.kingbase, "0.1.2");
  assert.deepEqual(result.nativeModules, ["kingbase"]);
});

test("keeps versions.json publish-relevant when it changes after the sync commit", () => {
  const repository = createRepository({ duckdb: "0.1.0" });
  git(repository, ["tag", "agents-v0.2.72"]);

  writeVersions(repository, { duckdb: "0.1.1" });
  commitAll(repository, "chore: bump module versions [skip ci]");
  writeVersions(repository, { duckdb: "0.1.2" });
  commitAll(repository, "chore: adjust DuckDB agent version");

  const baseline = resolveAgentReleaseBaseline({
    prevTag: "agents-v0.2.72",
    gitOutput: (args) => git(repository, args),
  });

  assert.equal(baseline.versionsChangedAfterSync, true);
  assert.deepEqual(baseline.versions, { duckdb: "0.1.1" });
  assert.deepEqual(baseline.changedFiles, ["agents/versions.json"]);
});

function createRepository(versions) {
  const repository = mkdtempSync(join(tmpdir(), "dbx-agent-release-"));
  git(repository, ["init", "--initial-branch=main"]);
  git(repository, ["config", "commit.gpgsign", "false"]);
  git(repository, ["config", "user.name", "DBX Test"]);
  git(repository, ["config", "user.email", "dbx-test@example.com"]);
  mkdirSync(join(repository, "agents/drivers/kingbase-go"), { recursive: true });
  mkdirSync(join(repository, "agents/drivers/duckdb"), { recursive: true });
  writeVersions(repository, versions);
  writeFileSync(join(repository, "agents/drivers/kingbase-go/kingbase_metadata.go"), "package main\n");
  writeFileSync(join(repository, "agents/drivers/duckdb/Cargo.toml"), '[package]\nname = "duckdb-test"\n');
  commitAll(repository, "feat(agents): initial release state");
  return repository;
}

function writeVersions(repository, versions) {
  mkdirSync(join(repository, "agents"), { recursive: true });
  writeFileSync(join(repository, "agents/versions.json"), `${JSON.stringify(versions, null, 2)}\n`);
}

function commitAll(repository, message) {
  git(repository, ["add", "."]);
  git(repository, ["commit", "--no-gpg-sign", "-m", message]);
}

function git(repository, args) {
  return execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
}
