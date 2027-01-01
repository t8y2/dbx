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

export function rustInvocations(action, group, mode) {
  const args = rustCommand(action, group, mode);
  if (action !== "test" || (group !== "application" && group !== "workspace")) return [args];

  // Both the desktop and CLI publish a binary named dbx. Cargo points
  // integration tests at the same output path when it builds both packages.
  const command = args.slice(0, 3);
  const flags = args.slice(args.indexOf("--locked"), -2);
  const features = args.at(-1).split(",");
  const appPackages =
    group === "workspace"
      ? ["--workspace", "--exclude", "dbx-cli"]
      : rustGroups[group].filter((name) => name !== "dbx-cli").flatMap((name) => ["--package", name]);
  // The CLI dependency normally enables the MCP defaults in the combined build.
  const appFeatures = [...features, "dbx-mcp/default"].join(",");
  const cliFeatures = features.filter((feature) => feature.startsWith("dbx-core/")).join(",");
  return [
    [...command, ...appPackages, ...flags, "--features", appFeatures],
    [...command, "--package", "dbx-cli", ...flags, "--features", cliFeatures],
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let exitCode = 0;
  for (const args of rustInvocations(...process.argv.slice(2, 5))) {
    console.log(`cargo ${args.join(" ")}`);
    const result = spawnSync("cargo", args, { stdio: "inherit" });
    if (result.error) throw result.error;
    exitCode ||= result.status ?? 1;
    if (result.signal) break;
  }
  process.exit(exitCode);
}
