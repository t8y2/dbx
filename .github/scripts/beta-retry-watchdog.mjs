#!/usr/bin/env node
// Retry a failed nightly beta Release run exactly once so transient
// infrastructure failures (Maven Central 429, cross-compile OOM, broken
// pnpm-store cache restores) do not strand the beta release as a draft until
// someone reruns it by hand.
//
// Guard rails:
//   - only Release workflow runs whose branch is a vX.Y.Z-beta.YYYYMMDD.N tag
//   - only runs that failed within the last 2 days
//   - only the newest qualifying run (older stranded drafts are superseded)
//   - the tag's GitHub release must still be a draft (published betas are done)
//   - no app release may have been published after the run started (already superseded)
//   - run_attempt must be 1 (retry once; a second failure stays for a human)

import { execFileSync } from "node:child_process";
import { matchingAgentRun } from "./agent-release-tags.mjs";

function ghJson(args) {
  const out = execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out.trim());
}

const repo = process.env.GITHUB_REPOSITORY;
const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;

const runs = ghJson([
  "run", "list", "--repo", repo,
  "--workflow", "release.yml",
  "--status", "failure",
  "--limit", "30",
  "--json", "databaseId,headBranch,headSha,attempt,createdAt,event",
]);

const candidates = runs
  .filter((run) => /^v\d+\.\d+\.\d+-beta\.\d{8}\.\d+$/.test(run.headBranch ?? ""))
  .filter((run) => Date.parse(run.createdAt) >= twoDaysAgo)
  .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

if (candidates.length === 0) {
  console.log("No failed beta Release runs in the last 2 days.");
  process.exit(0);
}

const run = candidates[0];
const tag = run.headBranch;
console.log(`Newest failed beta run: ${tag} run ${run.databaseId} (created ${run.createdAt}, event ${run.event}).`);

if (run.attempt !== 1) {
  console.log(`Skip: already retried (attempt ${run.attempt}).`);
  process.exit(0);
}

// A newer beta run that is still building (for example a rescue rerun in
// progress) supersedes this failed one; retrying an older draft underneath it
// could publish stale content onto the beta channel after the newer build.
const busy = ["in_progress", "queued"].flatMap((status) =>
  ghJson([
    "run", "list", "--repo", repo,
    "--workflow", "release.yml",
    "--status", status,
    "--limit", "15",
    "--json", "headBranch,createdAt",
  ]),
).filter((r) => /^v\d+\.\d+\.\d+-beta\.\d{8}\.\d+$/.test(r.headBranch ?? ""));
if (busy.some((r) => Date.parse(r.createdAt) > Date.parse(run.createdAt))) {
  console.log("Skip: a newer beta Release run is queued or still in progress.");
  process.exit(0);
}

let release;
try {
  release = ghJson(["release", "view", tag, "--repo", repo, "--json", "isDraft"]);
} catch {
  console.log("Skip: no GitHub release found for the tag.");
  process.exit(0);
}
if (!release.isDraft) {
  console.log("Skip: release is no longer a draft.");
  process.exit(0);
}

const published = ghJson([
  "release", "list", "--repo", repo,
  "--exclude-drafts", "--limit", "10",
  "--json", "tagName,publishedAt",
]);
const supersededBy = published.find(
  (rel) => /^v\d+\.\d+\.\d+(-beta\.\d{8}\.\d+)?$/.test(rel.tagName) && rel.tagName !== tag && Date.parse(rel.publishedAt) > Date.parse(run.createdAt),
);
if (supersededBy) {
  console.log(`Skip: ${supersededBy.tagName} was published after this run started.`);
  process.exit(0);
}

// A retry of publish cannot repair a separate Agents Release. Preserve the
// single automatic retry until the exact release that blocked this beta succeeds.
const { jobs } = ghJson(["api", `repos/${repo}/actions/runs/${run.databaseId}/jobs?per_page=100`]);
const gatePrefix = "Wait for the matching Agents Release ";
const blocked = jobs.flatMap((job) => job.steps ?? [])
  .find((step) => step.conclusion === "failure" && step.name.startsWith(gatePrefix));
if (blocked) {
  // Client-only betas depend on an earlier commit. Older gate names only
  // included the tag and always referred to the beta commit itself.
  const [blockedTag, agentSha = run.headSha] = blocked.name.slice(gatePrefix.length).split(" at ");
  const { workflow_runs: builds } = ghJson(["api", `repos/${repo}/actions/workflows/agents-release.yml/runs?head_sha=${agentSha}`]);
  const release = matchingAgentRun(builds, blockedTag, agentSha);
  if (release?.conclusion !== "success") {
    if (release?.status === "completed") {
      // Retry only a runner startup failure. A step that ran and failed needs
      // to surface its own error, and the beta retry stays available.
      if (release.run_attempt === 1 && ["startup_failure", "failure"].includes(release.conclusion)) {
        const { jobs: agentJobs } = ghJson(["api", "repos/" + repo + "/actions/runs/" + release.id + "/jobs?per_page=100"]);
        const failedJobs = agentJobs.filter((job) => !["success", "skipped"].includes(job.conclusion));
        const startupFailure = release.conclusion === "startup_failure" || failedJobs.some((job) => job.conclusion === "startup_failure");
        if (startupFailure && failedJobs.every((job) => job.conclusion === "startup_failure")) {
          console.log("Retrying agent runner startup for " + blockedTag + " (" + release.html_url + ").");
          execFileSync("gh", ["run", "rerun", String(release.id), "--repo", repo, "--failed"], { stdio: "inherit" });
          process.exit(0);
        }
      }
      console.log("::warning::Agents Release " + blockedTag + " failed: " + release.html_url);
    }
    console.log(`Skip: waiting for ${blockedTag} to succeed before retrying publish.`);
    process.exit(0);
  }
}

console.log(`Retrying failed jobs of run ${run.databaseId}.`);
execFileSync(
  "gh",
  ["run", "rerun", String(run.databaseId), "--repo", repo, "--failed"],
  { stdio: "inherit" },
);
