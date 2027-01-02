import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const workflow = readFileSync(new URL("../workflows/daily-beta-release.yml", import.meta.url), "utf8");
const script = workflow.match(/        run: \|\n((?:          [^\n]*\n|\n)*)/)[1].replace(/^ {10}/gm, "");

function runDaily(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "dbx-daily-beta-test-"));
  const statePath = join(root, "state.json");
  const gh = join(root, "gh");
  writeFileSync(statePath, JSON.stringify({ calls: [] }));
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(process.env.MOCK_GH_STATE, "utf8"));
state.calls.push(args);
const save = () => fs.writeFileSync(process.env.MOCK_GH_STATE, JSON.stringify(state));
save();
if (args[0] === "release" && args[1] === "view") {
  if (args[2] === "--repo") { console.log("v0.6.59"); process.exit(0); }
  process.exit(1);
}
if (args[0] === "release" && args[1] === "list") {
  // No previous releases are listed in these fixtures.
  process.exit(0);
}
if (args[0] === "api" && args[1]?.includes("/git/ref/tags/")) {
  process.exit(1);
}
if (args[0] === "api" && args[1]?.includes("/git/matching-refs/tags/")) {
  // 孤儿 tag（有 ref 无 release）：新逻辑从 matching-refs 取当天最高序列继续，不再复用低位空位
  if (process.env.MOCK_ORPHAN_TAG) {
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    console.log("refs/tags/v0.6.60-beta." + today + ".1");
  }
  process.exit(0);
}
if (args[0] === "api" && args[1] === "--method" && args[2] === "POST") {
  state.tag = args.find(arg => arg.startsWith("ref=refs/tags/"))?.slice("ref=refs/tags/".length);
  state.sha = args.find(arg => arg.startsWith("sha="))?.slice(4);
  save(); process.exit(state.tag && state.sha === process.env.GITHUB_SHA ? 0 : 1);
}
if (args[0] === "release" && args[1] === "create") {
  if (!state.tag || args[2] !== state.tag || !args.includes("--verify-tag")) process.exit(1);
  state.release = args[2]; save(); process.exit(0);
}
if (args[0] === "workflow" && args[1] === "run") {
  const ref = args[args.indexOf("--ref") + 1];
  if (!state.release || ref !== state.tag || !args.includes("release_tag=" + ref)) process.exit(1);
  if (process.env.GH_TOKEN !== "test-dispatch-token") process.exit(1);
  state.dispatched = ref; save(); process.exit(0);
}
process.exit(1);
`);
  chmodSync(gh, 0o755);
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      MOCK_GH_STATE: statePath,
      GITHUB_REPOSITORY: "example/dbx",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: "a".repeat(40),
      REQUESTED_BASE_VERSION: "0.6.60",
      FORCE_BUILD: "",
      GH_TOKEN: "test-release-token",
      RELEASE_WORKFLOW_TOKEN: "test-dispatch-token",
      ...options,
    },
  });
  return { ...result, state: JSON.parse(readFileSync(statePath, "utf8")) };
}

test("daily beta creates a real tag before creating the draft and dispatching its build", () => {
  const result = runDaily();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.state.dispatched, /^v0\.6\.60-beta\.\d{8}\.1$/);
  assert.equal(result.state.sha, "a".repeat(40));
  assert.ok(result.state.calls.at(-1).includes("release_agents=true"));
});

test("manual beta from another branch cannot publish shared drivers", () => {
  const result = runDaily({ GITHUB_REF: "refs/heads/feature" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.state.calls.at(-1).includes("release_agents=false"));
});

test("daily beta skips a tag left behind without a release", () => {
  const result = runDaily({ MOCK_ORPHAN_TAG: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.state.dispatched, /^v0\.6\.60-beta\.\d{8}\.2$/);
});

test("daily beta refuses to create refs when the workflow dispatch token is absent", () => {
  const result = runDaily({ RELEASE_WORKFLOW_TOKEN: "" });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /MCP_RELEASE_TOKEN is required/);
  assert.equal(result.state.tag, undefined);
  assert.equal(result.state.release, undefined);
});

test("agent publication does not supersede a failed daily beta for the retry watchdog", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dbx-beta-watchdog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gh = join(root, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[1] === "list" && args[0] === "run") {
  console.log(JSON.stringify(args.includes("failure") ? [{
    databaseId: 42, headBranch: "v1.0.1-beta.20261222.1", headSha: "abc", attempt: 1,
    createdAt: new Date(Date.now() - 60000).toISOString(),
  }] : []));
} else if (args[0] === "api" && args[1].includes("/runs/42/jobs")) {
  const name = "Wait for the matching Agents Release agents-v0.2.176" + (process.env.AGENT_SHA ? " at " + process.env.AGENT_SHA : "");
  const steps = process.env.AGENT_STATUS ? [{ name, conclusion: "failure" }] : [];
  console.log(JSON.stringify({ jobs: [{ steps }] }));
} else if (args[0] === "api" && args[1].includes("/runs/176/jobs")) {
  console.log(JSON.stringify({ jobs: JSON.parse(process.env.AGENT_JOB_RESULTS).map((conclusion) => ({ conclusion })) }));
} else if (args[0] === "api" && args[1].endsWith("agents-release.yml/runs?head_sha=" + (process.env.AGENT_SHA || "abc"))) {
  console.log(JSON.stringify({ workflow_runs: [
    { head_branch: "agents-v0.2.175", head_sha: "abc", conclusion: "success" },
    { head_branch: "agents-v0.2.176", head_sha: process.env.AGENT_SHA || "abc", event: "push", conclusion: process.env.AGENT_STATUS,
      status: "completed", run_attempt: Number(process.env.AGENT_ATTEMPT), id: 176, html_url: "https://example.invalid/176" },
    { head_branch: "agents-v0.2.176", head_sha: "abc", event: "workflow_dispatch", conclusion: "success" },
  ] }));
} else if (args[1] === "view") {
  console.log('{"isDraft":true}');
} else if (args[1] === "list") {
  console.log(JSON.stringify([{ tagName: process.env.PUBLISHED_TAG, publishedAt: new Date().toISOString() }]));
} else if (args[1] === "rerun") {
  console.log(args.join(" "));
} else process.exit(1);
`,
    { mode: 0o755 },
  );
  function run(tag, agentStatus = "", agentSha = "", agentJobResults = ["failure"], agentAttempt = 1) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "beta-retry-watchdog.mjs")], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "example/dbx", PUBLISHED_TAG: tag, AGENT_STATUS: agentStatus, AGENT_SHA: agentSha, AGENT_JOB_RESULTS: JSON.stringify(agentJobResults), AGENT_ATTEMPT: String(agentAttempt) },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.match(run("agents-v0.2.176"), /run rerun 42 --repo example\/dbx --failed/);
  assert.match(run("agents-v0.2.176", "failure"), /Skip: waiting for agents-v0.2.176/);
  assert.match(run("agents-v0.2.176", "success"), /run rerun 42 --repo example\/dbx --failed/);
  assert.match(run("agents-v0.2.176", "failure", "def"), /Skip: waiting for agents-v0.2.176/);
  assert.match(run("agents-v0.2.176", "success", "def"), /run rerun 42 --repo example\/dbx --failed/);
  const startup = run("agents-v0.2.176", "failure", "def", ["startup_failure", "skipped"]);
  assert.match(startup, /run rerun 176 --repo example\/dbx --failed/);
  assert.doesNotMatch(startup, /rerun 42/);
  for (const results of [
    run("agents-v0.2.176", "failure", "def", ["startup_failure", "failure"]),
    run("agents-v0.2.176", "failure", "def", ["startup_failure"], 2),
  ]) {
    assert.match(results, /::warning::Agents Release agents-v0.2.176 failed/);
    assert.doesNotMatch(results, /rerun \d+/);
  }
  assert.match(run("v1.0.1-beta.20261222.2"), /Skip: v1.0.1-beta/);
  assert.match(run("v1.0.1"), /Skip: v1.0.1 was published/);
});
