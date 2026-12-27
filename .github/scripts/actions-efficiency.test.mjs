import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detectIssueCommand, handleIssueCommand } from "./issue-commands.mjs";
import { writeContributorSnapshot } from "../../docs/scripts/contributor-snapshot.mjs";

function workflow(name) {
  return readFileSync(new URL(`../workflows/${name}.yml`, import.meta.url), "utf8");
}

function job(content, name) {
  const jobs = content.slice(content.indexOf("\njobs:\n") + 7);
  const definitions = [...jobs.matchAll(/^  ([\w-]+):\s*$/gm)];
  const index = definitions.findIndex((match) => match[1] === name);
  assert.ok(index >= 0, `missing job ${name}`);
  return jobs.slice(definitions[index].index, definitions[index + 1]?.index ?? jobs.length);
}

function step(content, name) {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line === `      - name: ${name}`);
  assert.ok(start >= 0, `missing step ${name}`);
  const end = lines.findIndex((line, index) => index > start && /^(?:      - | {0,2}\S)/.test(line));
  return `${lines.slice(start, end === -1 ? undefined : end).join("\n")}\n`;
}

// Evaluates the first `if:` in the block: job conditions indent by four spaces,
// step conditions by eight, so the indent is taken from the `if:` line itself.
function evaluateCondition(content, github, context = {}) {
  const folded = content.match(/^([ \t]*)if: >-\n((?:\1  [^\n]*\n)+)/m);
  const expression = (folded?.[2] ?? content.match(/^[ \t]*if: (.+)$/m)?.[1])?.trim();
  assert.ok(expression, "missing condition");
  const names = ["github", "contains", ...Object.keys(context)];
  const evaluate = new Function(...names, `return (${expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "")});`);
  return evaluate(
    github,
    (search, item) =>
      String(search ?? "")
        .toLowerCase()
        .includes(String(item).toLowerCase()),
    ...Object.values(context),
  );
}

function commentEvent(body, { userType = "User", login = "contributor", pullRequest = false } = {}) {
  return {
    repository_owner: "t8y2",
    event: {
      issue: { pull_request: pullRequest ? { url: "https://api.github.com/repos/t8y2/dbx/pulls/123" } : undefined },
      comment: { body, user: { type: userType, login } },
    },
  };
}

test("issue command prefilter admits every supported command and skips unrelated comments", async () => {
  // Issue commands run on the triage job of the merged workflow: the job wakes up
  // for a command, then the token and handler steps apply the exact filter. The
  // comment author is the event sender.
  const triage = job(workflow("issue-automation"), "triage");
  const token = step(triage, "Create DBX bot token");
  const handler = step(triage, "Handle issue command");
  const routes = (body, { userType = "User", pullRequest = false, action = "created", deleted = "false" } = {}) => {
    const github = commentEvent(body, { userType, pullRequest });
    github.event_name = "issue_comment";
    github.event.action = action;
    github.event.sender = { type: userType, login: "contributor" };
    const steps = { spam: { outputs: { deleted } } };
    return {
      job: evaluateCondition(triage, github),
      token: evaluateCondition(token, github, { steps }),
      handler: evaluateCondition(handler, github, { steps }),
    };
  };
  for (const body of ["/claim", "please /claim this", "\t/claim\n", "/unclaim", " /unclaimed\n", "\t/close\r\n"]) {
    assert.ok(detectIssueCommand(body), body);
    assert.deepEqual(routes(body), { job: true, token: true, handler: true }, body);
    assert.deepEqual(routes(body, { userType: "Bot" }), { job: false, token: false, handler: false }, body);
    // A pull request comment is still scanned as spam, but never treated as a command.
    assert.deepEqual(routes(body, { pullRequest: true }), { job: true, token: false, handler: false }, body);
  }
  for (const body of ["Thanks!", "Fixed in abc123", "", null]) {
    assert.deepEqual(routes(body), { job: true, token: false, handler: false }, String(body));
  }
  // A deleted spam comment and an edited comment never reach the handler or mint a token.
  assert.deepEqual(routes("/claim", { deleted: "true" }), { job: true, token: false, handler: false });
  assert.deepEqual(routes("/claim", { action: "edited" }), { job: true, token: false, handler: false });
  for (const body of ["/claimable", "please /close", "/unclaim more", "/CLAIM"]) {
    assert.equal(routes(body).handler, true);
    assert.deepEqual(await handleIssueCommand({ commentBody: body, commentUserType: "User", client: {} }), { status: "ignored" });
  }
});

test("spam guard delegates matching to the tested script and also watches edits", () => {
  const content = workflow("issue-automation");
  assert.match(content, /issue_comment:\s+types: \[created, edited\]/);
  assert.match(content, /issues:\s+types: \[opened, edited, reopened\]/);
  assert.match(content, /node \.github\/scripts\/spam-comment-guard\.mjs/);
  assert.match(content, /PROJECT_AUTOMATION_TOKEN/);
  // The scan keeps the guard the standalone workflow had: bots and the owner are skipped.
  const scan = step(job(content, "triage"), "Scan for malicious content");
  const sender = (type, login) => ({ repository_owner: "t8y2", event: { sender: { type, login } } });
  assert.equal(evaluateCondition(scan, sender("User", "contributor")), true);
  assert.equal(evaluateCondition(scan, sender("Bot", "dependabot")), false);
  assert.equal(evaluateCondition(scan, sender("User", "t8y2")), false);
  // The body is read from the event payload, never interpolated: the only other
  // uses in the merged workflow are contains() arguments and the handler's env mapping.
  assert.doesNotMatch(scan, /github\.event\.(?:comment|issue)\.body/);
  for (const match of content.matchAll(/github\.event\.(?:comment|issue)\.body/g)) {
    const before = content.slice(Math.max(0, match.index - 9), match.index);
    const after = content.slice(match.index, match.index + 30);
    assert.ok(before === "contains(" || /^github\.event\.comment\.body \}\}/.test(after), `interpolated body: ${after}`);
  }
});

test("PR notification automation stays disabled while its configuration is retained", () => {
  const content = workflow("notify");
  assert.match(content, /# pull_request_target:\s+#\s+types: \[closed\]/);
  assert.match(content, /^  workflow_dispatch:/m);
  assert.doesNotMatch(content, /^  (?:pull_request_target|pull_request|issues|release|push|schedule):/m);
  assert.equal(evaluateCondition(job(content, "notify"), { event: { pull_request: { merged: true } } }), true);
  assert.equal(evaluateCondition(job(content, "notify"), { event: { pull_request: { merged: false } } }), false);
  assert.equal(evaluateCondition(job(content, "notify"), { event: { pull_request: {} } }), false);
});

test("CNB owns Linux plugin checks while cross-platform verification stays on GitHub", () => {
  const content = workflow("plugin-dev-host");
  const checks = job(content, "checks");
  const tests = job(content, "test");
  assert.match(checks, /if: \$\{\{ false \}\}/);
  assert.match(checks, /runs-on: ubuntu-24\.04/);
  assert.match(checks, /npm run lint --prefix plugins\/sdk\/dev-host/);
  assert.match(checks, /npm run fmt:check --prefix plugins\/sdk\/dev-host/);
  assert.doesNotMatch(checks, /cargo|setup-go|rust-toolchain/);
  assert.match(tests, /os: \[macos-15, windows-2022\]/);
  assert.doesNotMatch(tests, /ubuntu-24\.04/);
  assert.doesNotMatch(tests, /npm run (?:lint|fmt:check)/);
  for (const command of ["npm test --prefix plugins/sdk/dev-host", "cargo nextest run", "cargo test --doc", "npm test --prefix packages/plugin-cli", "node scripts/verify-plugin-cli-package.mjs", "DBX_PLUGIN_CLI_VERIFY_NATIVE: '1'"]) {
    assert.ok(tests.includes(command), command);
  }
  assert.match(content, /group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\s+cancel-in-progress: true/);
});

test("contributor refresh is weekly and remains manually available", () => {
  const content = workflow("contributors");
  assert.match(content, /cron: "0 18 \* \* 0"/);
  assert.match(content, /workflow_dispatch:/);
});

test("GitHub script selection excludes planner tests only when fast checks own them", () => {
  const content = job(workflow("ci"), "github-scripts");
  const script = content.match(/run: \|\n((?:          [^\n]*\n)+)/)[1].replace(/^          /gm, "");
  const repository = new URL("../../", import.meta.url);
  const files = readdirSync(new URL(".github/scripts/", repository)).filter((file) => file.endsWith(".test.mjs"));
  for (const fast of ["true", "false", ""]) {
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", `node() { printf '%s\\n' "$@"; }\n${script}`], {
      cwd: repository,
      encoding: "utf8",
      env: { ...process.env, FAST_CHECKS: fast },
    });
    assert.equal(result.status, 0, result.stderr);
    const selected = result.stdout.trim().split("\n").slice(1).sort();
    const expected = files
      .filter((file) => fast !== "true" || !file.startsWith("ci-"))
      .map((file) => `.github/scripts/${file}`)
      .sort();
    assert.deepEqual(selected, expected);
    assert.ok(selected.includes(".github/scripts/actions-efficiency.test.mjs"));
  }
});

async function snapshotFixture(context) {
  const directory = await mkdtemp(join(tmpdir(), "dbx-contributor-snapshot-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "data", "contributors.json");
}

function snapshot() {
  return { repository: "t8y2/dbx", generatedAt: "2026-10-01T18:00:00.000Z", stars: 10, contributors: [{ login: "contributor", commits: 3, mergedPullRequests: 1 }] };
}

test("a missing contributor snapshot is created and timestamp-only refreshes preserve exact bytes", async (context) => {
  const outputPath = await snapshotFixture(context);
  const original = snapshot();
  assert.equal(await writeContributorSnapshot(outputPath, original), true);
  const originalBytes = await readFile(outputPath, "utf8");
  assert.equal(originalBytes, `${JSON.stringify(original, null, 2)}\n`);
  const refreshed = { ...original, generatedAt: "2026-10-08T18:00:00.000Z" };
  assert.equal(await writeContributorSnapshot(outputPath, refreshed), false);
  assert.equal(await readFile(outputPath, "utf8"), originalBytes);
  assert.equal(refreshed.generatedAt, "2026-10-08T18:00:00.000Z");
});

test("actual contributor, star and repository changes update the snapshot", async (context) => {
  const outputPath = await snapshotFixture(context);
  const original = snapshot();
  for (const updated of [
    { ...original, stars: 11 },
    { ...original, repository: "other/dbx" },
    { ...original, contributors: [{ ...original.contributors[0], commits: 4 }] },
    { ...original, contributors: [] },
  ]) {
    await writeContributorSnapshot(outputPath, original);
    const refreshed = { ...updated, generatedAt: "2026-10-08T18:00:00.000Z" };
    assert.equal(await writeContributorSnapshot(outputPath, refreshed), true);
    assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), refreshed);
  }
});

test("invalid contributor snapshots and filesystem errors are not silently overwritten", async (context) => {
  const outputPath = await snapshotFixture(context);
  await writeContributorSnapshot(outputPath, snapshot());
  await writeFile(outputPath, "invalid JSON");
  await assert.rejects(writeContributorSnapshot(outputPath, snapshot()), SyntaxError);
  assert.equal(await readFile(outputPath, "utf8"), "invalid JSON");
  await assert.rejects(writeContributorSnapshot(join(outputPath, "invalid"), snapshot()), { code: "ENOTDIR" });
});
