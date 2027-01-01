// Run in a full checkout of the daily beta tag.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { evaluateAgentVersionBump, parseLegacyStandaloneProjects, resolveAgentReleaseBaseline, shouldBuildAgentJre } from "./bump-agent-versions.mjs";
import { agentReleaseSha, agentReleaseTags, git, isAncestor, matchingAgentRun, promotedAgentTag } from "./agent-release-tags.mjs";

function nextTag(tag, sha) {
  return { tag: tag.replace(/\d+$/, (patch) => String(Number(patch) + 1)), sha, create: true };
}

function plan() {
  const { GITHUB_SHA: sha, GITHUB_REF_NAME: beta, GITHUB_REPOSITORY: repo } = process.env;
  if (!/^v\d+\.\d+\.\d+-beta\.\d{8}\.\d+$/.test(beta) || git("rev-parse", "HEAD") !== sha || !isAncestor(sha, "origin/main")) {
    throw new Error("Only a beta tag built from main can publish shared agents.");
  }

  const tags = agentReleaseTags();
  const [previous] = tags;
  if (!previous) throw new Error("Cannot determine the previous agents release.");
  const previousSha = agentReleaseSha(previous);
  if (previousSha === sha) return { tag: previous, sha, create: false };
  if (!isAncestor(previousSha, sha)) {
    throw new Error("Refusing to publish an older or divergent beta over " + previous + ".");
  }

  const published = promotedAgentTag(tags);
  if (!published || !isAncestor(agentReleaseSha(published), previousSha)) {
    throw new Error("Cannot identify a promoted Agents Release in this history.");
  }
  if (published !== previous) {
    if (!repo) throw new Error("Missing repository for Agents Release status lookup.");
    const endpoint = "repos/" + repo + "/actions/workflows/agents-release.yml/runs?head_sha=" + previousSha;
    const { workflow_runs: runs } = JSON.parse(execFileSync("gh", ["api", endpoint], { encoding: "utf8" }));
    const run = matchingAgentRun(runs, previous, previousSha);
    if (run?.status !== "completed" || !["failure", "cancelled", "timed_out", "startup_failure"].includes(run.conclusion)) {
      throw new Error("Waiting for " + previous + " to finish or reach agents-latest." + (run?.html_url ? " " + run.html_url : ""));
    }
    console.log("Superseding failed " + previous + " from the published baseline " + published + ".");
    return nextTag(previous, sha);
  }

  const baseline = resolveAgentReleaseBaseline({ prevTag: published });
  const { changedModules } = evaluateAgentVersionBump({
    versions: JSON.parse(readFileSync("agents/versions.json", "utf8")),
    prevVersions: baseline.versions,
    legacyStandaloneModules: parseLegacyStandaloneProjects(readFileSync("agents/build.gradle", "utf8")),
    changedFiles: baseline.changedFiles,
  });
  const buildJre = shouldBuildAgentJre(baseline.changedFiles);
  if (!changedModules.length && !buildJre) {
    console.log("No driver or JRE changes since " + published + ". Verify its publication before releasing the beta.");
    return { tag: published, sha: previousSha, create: false };
  }

  console.log("Changed agents since " + published + ": " + (changedModules.join(", ") || "none") + ". Rebuild JRE: " + buildJre);
  return nextTag(previous, sha);
}

const { tag, sha, create } = plan();
console.log((create ? "Create " : "Reuse ") + tag + " at " + sha);
appendFileSync(process.env.GITHUB_OUTPUT, "tag=" + tag + "\nsha=" + sha + "\ncreate=" + create + "\n");
