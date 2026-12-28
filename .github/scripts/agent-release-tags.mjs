// Both the beta planner and the actual build must compare against the same
// version, even for lightweight tags whose creator date is the commit date.
import { execFileSync } from "node:child_process";

export function agentReleaseTags() {
  return execFileSync("git", ["tag", "--list", "agents-v*", "--sort=-version:refname"], { encoding: "utf8" })
    .split("\n")
    .filter((tag) => /^agents-v\d+\.\d+\.\d+$/.test(tag));
}

export function previousAgentTag(current) {
  const [latest, previous] = agentReleaseTags();
  if (latest !== current || !current) throw new Error(`Refusing to publish ${current}. Expected the newest agent tag ${latest}.`);
  return previous ?? "";
}
