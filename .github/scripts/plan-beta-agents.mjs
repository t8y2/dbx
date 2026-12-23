// Run in a full checkout of the daily beta tag. The agents-v* workflow reads
// the same files at the same commit and owns version bumps and asset reuse.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { evaluateAgentVersionBump, parseLegacyStandaloneProjects, resolveAgentReleaseBaseline, shouldBuildAgentJre } from "./bump-agent-versions.mjs";
import { agentReleaseTags } from "./agent-release-tags.mjs";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function plan() {
  const { GITHUB_SHA: sha, GITHUB_REF_NAME: beta } = process.env;
  if (!/^v\d+\.\d+\.\d+-beta\.\d{8}\.\d+$/.test(beta) || git("rev-parse", "HEAD") !== sha || git("merge-base", "origin/main", "HEAD") !== sha) {
    throw new Error("Only a beta tag built from main can publish shared agents.");
  }

  const [previous] = agentReleaseTags();
  if (!previous) throw new Error("Cannot determine the previous agents release.");
  const previousSha = git("rev-parse", previous + "^{commit}");
  // Reruns must wait for the original build, even if it failed after tagging.
  if (previousSha === sha) return { tag: previous, create: false };
  if (git("merge-base", previous, "HEAD") !== previousSha) {
    throw new Error(`Refusing to publish an older or divergent beta over ${previous}.`);
  }
  if (git("rev-parse", "refs/tags/agents-latest^{commit}") !== previousSha) {
    throw new Error(`${previous} has not reached agents-latest. Finish or recover that release before publishing another beta.`);
  }

  const baseline = resolveAgentReleaseBaseline({ prevTag: previous });
  const { changedModules } = evaluateAgentVersionBump({
    versions: JSON.parse(readFileSync("agents/versions.json", "utf8")),
    prevVersions: baseline.versions,
    legacyStandaloneModules: parseLegacyStandaloneProjects(readFileSync("agents/build.gradle", "utf8")),
    changedFiles: baseline.changedFiles,
  });
  const buildJre = shouldBuildAgentJre(baseline.changedFiles);
  if (!changedModules.length && !buildJre) {
    console.log(`No driver or JRE changes since ${previous}. Skipping Agents Release.`);
    return;
  }
  console.log(`Changed agents since ${previous}: ${changedModules.join(", ") || "none"}. Rebuild JRE: ${buildJre}`);
  const tag = previous.replace(/\d+$/, (patch) => String(Number(patch) + 1));
  return { tag, create: true };
}

const release = plan();
if (release) {
  console.log(`${release.create ? "Create" : "Reuse"} ${release.tag} at ${process.env.GITHUB_SHA}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `tag=${release.tag}\ncreate=${release.create}\n`);
}
