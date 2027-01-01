// Agent release numbers and the last successfully promoted commit are distinct.
import { execFileSync, spawnSync } from "node:child_process";

export function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

export function agentReleaseTags() {
  return git("tag", "--list", "agents-v*", "--sort=-version:refname")
    .split("\n")
    .filter((tag) => /^agents-v\d+\.\d+\.\d+$/.test(tag));
}

export function agentReleaseSha(ref) {
  return git("rev-parse", "refs/tags/" + ref + "^{commit}");
}

export function isAncestor(base, head) {
  const { status, error } = spawnSync("git", ["merge-base", "--is-ancestor", base, head]);
  if (error) throw error;
  if (status === 0 || status === 1) return status === 0;
  throw new Error("Could not check the agent release ancestry.");
}

export function promotedAgentTag(tags = agentReleaseTags()) {
  const { status, stdout, error } = spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/tags/agents-latest^{commit}"], { encoding: "utf8" });
  if (error) throw error;
  if (status === 1) return "";
  if (status !== 0) throw new Error("Could not resolve agents-latest.");
  const sha = stdout.trim();
  const tag = tags.find((candidate) => agentReleaseSha(candidate) === sha);
  if (!tag) throw new Error("agents-latest does not identify a versioned Agents Release.");
  return tag;
}

export function agentBuildBaseline(current) {
  const tags = agentReleaseTags();
  const [newest, predecessor] = tags;
  if (!current || newest !== current) throw new Error("Refusing to build " + current + ". Expected the newest agent tag " + newest + ".");
  if (!predecessor) return { tag: "", supersedes: false };

  const published = promotedAgentTag(tags);
  if (!published || published === current || !isAncestor(agentReleaseSha(published), agentReleaseSha(current))) {
    throw new Error("A new build requires an earlier, promoted agent tag on the same history.");
  }
  return { tag: published, supersedes: published !== predecessor };
}

export function matchingAgentRun(runs, tag, sha) {
  const matching = runs.filter((run) => run.head_branch === tag && run.head_sha === sha);
  return matching.find((run) => run.event === "push") ??
    matching.find((run) => run.conclusion === "success") ??
    matching[0];
}
