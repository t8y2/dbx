import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const planner = fileURLToPath(new URL("./plan-beta-agents.mjs", import.meta.url));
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
  function plan(extra = {}) {
    const output = join(cwd, "outputs");
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [planner], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REF_NAME: "v0.6.85-beta.20261222.1", GITHUB_SHA: git("rev-parse", "HEAD"), ...extra },
    });
    return { ...result, output: readFileSync(output, "utf8") };
  }
  return { git, commit, plan };
}

test("beta uses the last driver tag, skips sync and tests, and reuses a tag on retry", (t) => {
  const { git, commit, plan } = checkout(t);
  commit("agents/versions.json", '{"kingbase":"0.1.78"}', "chore: bump module versions [skip ci]");
  commit("agents/drivers/kingbase-go/auth_test.go", "package main");
  commit("apps/desktop/client.ts", "client");
  const skipped = plan();
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(skipped.output, "");
  commit("agents/drivers/kingbase-go/third_party/gokb/conn.go", "package gokb");
  git("tag", "v0.6.85-beta.20261221.1");
  commit("apps/desktop/client.ts", "next client");
  const changed = plan();
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /kingbase/);
  assert.equal(changed.output, "tag=agents-v0.2.11\ncreate=true\n");
  git("tag", "agents-v0.2.11");
  assert.equal(plan().output, "tag=agents-v0.2.11\ncreate=false\n");
  commit("apps/desktop/client.ts", "later client");
  assert.match(plan().stderr, /has not reached agents-latest/);
  git("tag", "-f", "agents-latest", "agents-v0.2.11");
  assert.equal(plan().output, "");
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
  assert.equal(changed.output, "tag=agents-v0.2.11\ncreate=true\n");
  git("tag", "agents-v0.2.11");
  const agents = readFileSync(new URL("../workflows/agents-release.yml", import.meta.url), "utf8");
  const block = agents.slice(agents.indexOf("          PREV_TAG=$(node"), agents.indexOf("          SKIP_BUMP=false"));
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
  assert.match(ready, /agent_tag: \$\{\{ steps.agents.outputs.tag \}\}/);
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

test("the publish gate requires a successful Agents Release for both the tag and the commit", () => {
  const publish = workflow.slice(workflow.indexOf("\n  publish:\n"));
  const gate = publish.slice(0, publish.indexOf("- name: Publish draft release"));
  assert.match(gate, /needs: \[release-ready,/);
  assert.match(gate, /if: needs.release-ready.outputs.agent_tag != ''/);
  const script = gate.split("run: |\n")[1];
  function check(runs) {
    return spawnSync("bash", ["-c", 'gh() { echo "$RUNS"; }\nsleep() { :; }\n' + script], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "example/dbx", AGENT_TAG: "agents-v1.2.3", GITHUB_SHA: "abc", RUNS: JSON.stringify({ workflow_runs: runs }) },
    });
  }
  const run = { head_branch: "agents-v1.2.3", head_sha: "abc", status: "completed", conclusion: "success" };
  const ok = check([run]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(check([{ ...run, event: "workflow_dispatch", conclusion: "failure" }, { ...run, event: "push" }]).status, 0);
  assert.match(
    check([
      { ...run, head_sha: "other" },
      { ...run, head_branch: "agents-v1.2.2" },
    ]).stdout,
    /No Agents Release/,
  );
  for (const conclusion of ["cancelled", "failure"]) {
    const failed = check([{ ...run, conclusion }]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout, /Recover agents-v1.2.3/);
  }
});
