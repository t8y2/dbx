import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const planner = fileURLToPath(new URL("./plan-beta-agents.mjs", import.meta.url));
const bump = fileURLToPath(new URL("./bump-agent-versions.mjs", import.meta.url));
const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "dbx-beta-agents-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  function commit(file, data, subject = "change") {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), data);
    git("add", file);
    git("-c", "commit.gpgsign=false", "commit", "-qm", subject);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  }
  commit("agents/build.gradle", "");
  commit("agents/drivers/kingbase-go/main.go", "package main");
  commit("agents/versions.json", '{"kingbase":"0.1.77"}');
  git("tag", "agents-v0.2.9");
  git("tag", "agents-v0.2.10");
  git("tag", "agents-latest");
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/sh\n[ "$2" = "repos/example/dbx/actions/workflows/agents-release.yml/runs?head_sha=$MOCK_AGENT_SHA" ] || exit 1\nprintf "%s\\n" "$MOCK_AGENT_RUNS"\n', { mode: 0o755 });
  function plan(extra = {}) {
    const output = join(cwd, "outputs");
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [planner], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PATH: bin + ":" + process.env.PATH, GITHUB_REPOSITORY: "example/dbx", GITHUB_OUTPUT: output, GITHUB_REF_NAME: "v0.6.85-beta.20261222.1", GITHUB_SHA: git("rev-parse", "HEAD"), ...extra },
    });
    return { ...result, output: readFileSync(output, "utf8") };
  }
  return { git, commit, plan };
}

function expectedPlan(git, tag, create) {
  const sha = git("rev-parse", create ? "HEAD" : tag + "^{commit}");
  return `tag=${tag}\nsha=${sha}\ncreate=${create}\n`;
}

test("beta uses the last driver tag, skips sync and tests, and reuses a tag on retry", (t) => {
  const { git, commit, plan } = checkout(t);
  commit("agents/versions.json", '{"kingbase":"0.1.78"}', "chore: bump module versions [skip ci]");
  commit("agents/drivers/kingbase-go/auth_test.go", "package main");
  commit("apps/desktop/client.ts", "client");
  const skipped = plan();
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(skipped.output, expectedPlan(git, "agents-v0.2.10", false));
  commit("agents/drivers/kingbase-go/third_party/gokb/conn.go", "package gokb");
  git("tag", "v0.6.85-beta.20261221.1");
  commit("apps/desktop/client.ts", "next client");
  const changed = plan();
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /kingbase/);
  assert.equal(changed.output, expectedPlan(git, "agents-v0.2.11", true));
  git("tag", "agents-v0.2.11");
  assert.equal(plan().output, expectedPlan(git, "agents-v0.2.11", false));
});

test("only a failed unpublished candidate can be superseded", (t) => {
  const { git, commit, plan } = checkout(t);
  const baseline = git("rev-parse", "agents-latest");
  commit("agents/drivers/kingbase-go/main.go", "failed change");
  const failedSha = git("rev-parse", "HEAD");
  git("tag", "agents-v0.2.11");
  commit("agents/versions.json", '{"kingbase":"0.1.78"}', "chore: bump module versions [skip ci]");
  commit("agents/drivers/kingbase-go/main.go", "fixed change");
  const candidate = { head_branch: "agents-v0.2.11", head_sha: failedSha, event: "push", status: "completed", conclusion: "failure" };

  function planWith(runs) {
    return plan({ MOCK_AGENT_SHA: failedSha, MOCK_AGENT_RUNS: JSON.stringify({ workflow_runs: runs }) });
  }

  for (const runs of [
    [],
    [{ ...candidate, head_sha: baseline }],
    [{ ...candidate, status: "queued", conclusion: null }],
    [{ ...candidate, status: "in_progress", conclusion: null }],
    [{ ...candidate, conclusion: "success" }],
  ]) {
    assert.match(planWith(runs).stderr, /Waiting for agents-v0.2.11/);
  }
  assert.equal(planWith([candidate]).output, expectedPlan(git, "agents-v0.2.12", true));
  assert.equal(git("rev-parse", "agents-latest"), baseline);
  git("tag", "agents-v0.2.12");
  assert.equal(plan().output, expectedPlan(git, "agents-v0.2.12", false));
});

test("replacement builds use published versions and allocate fresh versions after a failed candidate", (t) => {
  const { git, commit } = checkout(t);
  commit("agents/drivers/kingbase-go/main.go", "unpublished native change");
  git("tag", "agents-v0.2.11");
  commit("agents/versions.json", '{"kingbase":"0.1.79"}', "chore: bump module versions [skip ci]");
  commit("agents/drivers/kingbase-go/main.go", "fixed native change");
  git("tag", "agents-v0.2.12");

  const cwd = git("rev-parse", "--show-toplevel");
  const tags = fileURLToPath(new URL("./agent-release-tags.mjs", import.meta.url));
  const baseline = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { agentBuildBaseline } from ' + JSON.stringify(tags) + '; console.log(JSON.stringify(agentBuildBaseline("agents-v0.2.12")));',
  ], { cwd, encoding: "utf8" });
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.deepEqual(JSON.parse(baseline.stdout), { tag: "agents-v0.2.10", supersedes: true });

  const output = join(cwd, "build-output");
  const registry = join(cwd, "agent-registry.json");
  // The promoted artifact has a version bump beyond the source tag.
  writeFileSync(registry, '{"drivers":{"kingbase":{"version":"0.1.78"}}}');
  const build = spawnSync(process.execPath, [bump, "--prev-tag", "agents-v0.2.10", "--published-registry", registry], {
    cwd, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output },
  });
  assert.equal(build.status, 0, build.stderr);
  assert.match(readFileSync(output, "utf8"), /^prev_versions=\{"kingbase":"0\.1\.78"\}$/m);
  assert.match(readFileSync(output, "utf8"), /^versions=\{"kingbase":"0\.1\.80"\}$/m);
  assert.match(readFileSync(output, "utf8"), /^native_modules=\["kingbase"\]$/m);

  git("tag", "-f", "agents-latest", "agents-v0.2.12");
  assert.equal(git("rev-parse", "agents-v0.2.11"), git("rev-parse", "HEAD^^"));
});

test("a client-only beta stays in draft after agents-latest moved but the registry upload failed", (t) => {
  const { git, commit, plan } = checkout(t);
  commit("agents/drivers/kingbase-go/main.go", "new");
  const tag = "agents-v0.2.11";
  const sha = git("rev-parse", "HEAD");
  git("tag", tag);
  git("tag", "-f", "agents-latest", tag);
  commit("apps/desktop/client.ts", "later client");
  const beta = git("rev-parse", "HEAD");
  const result = plan();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, expectedPlan(git, tag, false));

  const run = { head_branch: tag, head_sha: sha, event: "push", status: "completed", conclusion: "success" };
  const failed = checkGate([
    { ...run, head_sha: beta },
    { ...run, head_branch: "agents-v0.2.10" },
    { ...run, conclusion: "failure" },
  ], tag, sha, beta);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /Recover agents-v0.2.11/);
  const recovered = checkGate([{ ...run, run_attempt: 2 }], tag, sha, beta);
  assert.equal(recovered.status, 0, recovered.stderr);
});

test("older, non-main and non-beta sources cannot replace shared drivers", (t) => {
  const { git, commit, plan } = checkout(t);
  commit("agents/drivers/kingbase-go/main.go", "new");
  assert.match(plan({ GITHUB_REF_NAME: "v0.6.85" }).stderr, /Only a beta/);
  git("update-ref", "refs/remotes/origin/main", "HEAD^");
  assert.match(plan().stderr, /Only a beta/);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("tag", "agents-v0.2.11");
  git("checkout", "-q", "--detach", "HEAD^");
  assert.match(plan().stderr, /older or divergent/);
});

test("JRE-only changes use the same numeric predecessor for planning and recovery", (t) => {
  const { git, commit, plan } = checkout(t);
  git("tag", "agents-v0.2.99-rc1");
  commit(".github/workflows/agents-release.yml", "new JRE recipe");
  const changed = plan();
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(changed.output, expectedPlan(git, "agents-v0.2.11", true));
  git("tag", "agents-v0.2.11");
  const agents = readFileSync(new URL("../workflows/agents-release.yml", import.meta.url), "utf8");
  const block = agents.slice(agents.indexOf("          BASELINE=$(node"), agents.indexOf("          SKIP_BUMP=false"));
  const cwd = git("rev-parse", "--show-toplevel");
  mkdirSync(join(cwd, ".github/scripts"));
  writeFileSync(join(cwd, ".github/scripts/agent-release-tags.mjs"), readFileSync(new URL("./agent-release-tags.mjs", import.meta.url)));
  const sha = git("rev-parse", "HEAD");
  function recover(tag, runs = []) {
    return spawnSync("bash", ["-eo", "pipefail", "-c", 'gh() { echo "$RUNS"; }\n' + block + 'echo "$PREV_TAG"'], {
      cwd, encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF_NAME: tag, GITHUB_SHA: sha, RUNS: JSON.stringify({ workflow_runs: runs }) },
    });
  }
  const ok = recover("agents-v0.2.11");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "agents-v0.2.10");
  assert.notEqual(recover("agents-v0.2.10").status, 0);
  assert.notEqual(recover("agents-v0.2.11", [{ head_branch: "agents-v0.2.11" }]).status, 0);
  git("tag", "-f", "agents-latest", "HEAD");
  assert.notEqual(recover("agents-v0.2.11").status, 0);
});

test("only a new plan creates an immutable agent tag at the beta SHA using the bot token", () => {
  const ready = workflow.slice(workflow.indexOf("\n  release-ready:"), workflow.indexOf("\n  kylin-beta:"));
  assert.match(ready, /permissions:\s+actions: read\s+# [^\n]+\n\s+contents: write/);
  assert.match(ready, /agent_tag: \$\{\{ steps.agents.outputs.tag \}\}/);
  assert.match(ready, /agent_sha: \$\{\{ steps.agents.outputs.sha \}\}/);
  assert.match(ready, /inputs.release_agents && \(github.repository != 't8y2\/dbx'.*github.ref_type != 'tag'.*github.ref_name != inputs.release_tag[\s\S]*exit 1[\s\S]*Checkout daily beta/);
  assert.match(ready, /fetch-depth: 0[\s\S]*run: node .github\/scripts\/plan-beta-agents.mjs/);
  const trigger = ready.slice(ready.indexOf("- name: Trigger Agents Release"));
  assert.match(trigger, /if: steps.agents.outputs.create == 'true'/);
  assert.match(trigger, /GH_TOKEN: \$\{\{ steps.agent-token.outputs.token \}\}/);
  const result = spawnSync("bash", ["-c", 'gh() { echo "$*"; }\n' + trigger.split("run: |\n")[1]], {
    env: { GITHUB_REPOSITORY: "example/dbx", AGENT_TAG: "agents-v1.2.3", GITHUB_SHA: "abc" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "api --method POST repos/example/dbx/git/refs -f ref=refs/tags/agents-v1.2.3 -f sha=abc");
});

function checkGate(runs, tag = "agents-v1.2.3", sha = "abc", beta = sha) {
  const publish = workflow.slice(workflow.indexOf("\n  publish:\n"));
  const gate = publish.slice(0, publish.indexOf("- name: Publish draft release"));
  assert.match(gate, /needs: \[release-ready,/);
  assert.match(gate, /if: inputs.release_agents/);
  assert.ok(gate.includes("Wait for the matching Agents Release ${{ needs.release-ready.outputs.agent_tag }} at ${{ needs.release-ready.outputs.agent_sha }}"));
  assert.match(gate, /AGENT_TAG: \$\{\{ needs.release-ready.outputs.agent_tag \}\}/);
  assert.match(gate, /AGENT_SHA: \$\{\{ needs.release-ready.outputs.agent_sha \}\}/);
  const script = gate.split("run: |\n")[1];
  return spawnSync("bash", ["-c", `
    gh() {
      [[ "$2" == "repos/example/dbx/actions/workflows/agents-release.yml/runs?head_sha=$AGENT_SHA" ]] || return 1
      echo "$RUNS"
    }
    sleep() { :; }
  ` + script], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_REPOSITORY: "example/dbx", AGENT_TAG: tag, AGENT_SHA: sha, GITHUB_SHA: beta, RUNS: JSON.stringify({ workflow_runs: runs }) },
  });
}

test("the publish gate requires a successful Agents Release for both the tag and the commit", () => {
  const run = { head_branch: "agents-v1.2.3", head_sha: "abc", status: "completed", conclusion: "success" };
  const ok = checkGate([run]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(checkGate([], "", "abc").stderr, /Missing agent release tag/);
  assert.match(checkGate([], "agents-v1.2.3", "").stderr, /Missing agent release commit/);
  assert.equal(checkGate([{ ...run, event: "workflow_dispatch", conclusion: "failure" }, { ...run, event: "push" }]).status, 0);
  assert.match(
    checkGate([
      { ...run, head_sha: "other" },
      { ...run, head_branch: "agents-v1.2.2" },
    ]).stdout,
    /No Agents Release/,
  );
  for (const conclusion of ["cancelled", "failure"]) {
    const failed = checkGate([{ ...run, conclusion }]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout, /Recover agents-v1.2.3/);
  }
});
