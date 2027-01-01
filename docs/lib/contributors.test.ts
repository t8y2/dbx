import assert from "node:assert/strict";
import { test } from "vitest";
import { contributorAvatarUrl, dedupeContributors, rankContributors } from "./contributors";

const contributor = (login: string) => ({
  login,
  avatarUrl: `https://avatars.githubusercontent.com/${login}`,
  profileUrl: `https://github.com/${login}`,
  commits: 1,
  mergedPullRequests: 2,
  firstContributionAt: null,
  latestContributionAt: null,
});

test("dedupeContributors removes duplicate GitHub logins case-insensitively", () => {
  const first = contributor("BlueSkyXN");

  assert.deepEqual(dedupeContributors([first, contributor("blueskyxn"), contributor("other")]), [first, contributor("other")]);
});

test("dedupeContributors preserves the original contributor order", () => {
  const contributors = [contributor("first"), contributor("second"), contributor("third")];

  assert.deepEqual(dedupeContributors(contributors), contributors);
});

test("rankContributors preserves contributor details and ranks unique logins", () => {
  const first = contributor("First");
  const second = contributor("second");

  assert.deepEqual(rankContributors([first, contributor("first"), second]), [
    { contributor: first, position: 1 },
    { contributor: second, position: 2 },
  ]);
});

test("contributorAvatarUrl requests small GitHub avatars and preserves local images", () => {
  assert.equal(contributorAvatarUrl("https://avatars.githubusercontent.com/u/1?v=4"), "https://avatars.githubusercontent.com/u/1?v=4&s=64");
  assert.equal(contributorAvatarUrl("/avatars/contributor.png"), "/avatars/contributor.png");
});
