import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { rustGroups } from "./ci-config.mjs";

export function rustCommand(action, group, mode) {
  if (!["test", "doctest", "clippy", "tree"].includes(action) || !["full", "fast"].includes(mode) || (group !== "workspace" && !Object.hasOwn(rustGroups, group)) || (action === "clippy" && group !== "workspace")) {
    throw new Error(`Unknown Rust CI configuration: ${action}/${group}/${mode}`);
  }
  const capabilityFeatures = ["duckdb-sidecar", "dynamodb", "mq-admin", "sqlite-sqlcipher", "sqlserver-native-attention"];
  if (mode === "full") capabilityFeatures.push("system-fonts");
  const appFeatures = ["dbx", "dbx-core", "dbx-web"].flatMap((name) => capabilityFeatures.map((feature) => `${name}/${feature}`));
  const foundationFeatures = [
    "dbx-types/mq-admin",
    "dbx-types/openapi",
    "dbx-sql/duckdb-sidecar",
    "dbx-sql/openapi",
    "dbx-sql-data/openapi",
    "dbx-sql-schema/duckdb-sidecar",
    "dbx-platform/downloads",
    "dbx-platform/host-prompts",
    "dbx-platform/test-support",
    "dbx-plugin-runtime/default",
    "dbx-plugin-runtime/test-support",
  ];
  const features =
    group === "foundation"
      ? foundationFeatures
      : group === "drivers"
        ? [
            ...["duckdb-sidecar", "dynamodb", "mq-admin", "sqlite-bundled", "sqlite-sqlcipher", "sqlserver-native-attention", "test-support"].map((feature) => `dbx-drivers/${feature}`),
            "dbx-driver-agent/test-support",
            "dbx-driver-mysql/test-support",
            "dbx-driver-redis/test-support",
            "dbx-driver-support/test-support",
            "dbx-sqlite-worker/runtime",
            "dbx-types/openapi",
            "dbx-sql-data/openapi",
          ]
        : appFeatures;
  const packages = group === "workspace" ? ["--workspace"] : rustGroups[group].flatMap((name) => ["--package", name]);
  const command = action === "test" ? ["nextest", "run", "--no-fail-fast"] : action === "doctest" ? ["test", "--doc"] : [action];
  return [...command, ...packages, "--locked", ...(["test", "clippy"].includes(action) ? ["--timings"] : []), ...(action === "clippy" ? ["--all-targets"] : []), "--no-default-features", "--features", features.join(","), ...(action === "clippy" ? ["--", "-D", "warnings"] : [])];
}

// Compiling the dbx-core test binary alongside three other crates has
// repeatedly exhausted the 16 GiB application runner. Keep test parallelism
// and any stricter build limit configured by the runner.
export function rustBuildEnv(action, group, env, memoryLimit) {
  if (action !== "test" || group !== "application" || !(memoryLimit > 0 && memoryLimit <= 16 * 1024 ** 3)) return env;
  if (Number(env.CARGO_BUILD_JOBS) <= 2) return env;
  return { ...env, CARGO_BUILD_JOBS: "2" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = rustCommand(...process.argv.slice(2, 5));
  const env = rustBuildEnv(process.argv[2], process.argv[3], process.env, process.constrainedMemory());
  console.log(`cargo ${args.join(" ")}`);
  if (env !== process.env) console.log(`Limiting Cargo build jobs to ${env.CARGO_BUILD_JOBS} for the application tests`);
  const result = spawnSync("cargo", args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
