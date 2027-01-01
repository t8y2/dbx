import type { ContributorActivity } from "@/lib/contributorActivity";

export type RankedContributor = { contributor: ContributorActivity; position: number };

export function contributorAvatarUrl(avatarUrl: string, size = 64): string {
  try {
    const url = new URL(avatarUrl);
    if (url.hostname !== "avatars.githubusercontent.com") return avatarUrl;
    url.searchParams.set("s", String(size));
    return url.toString();
  } catch {
    return avatarUrl;
  }
}

export function dedupeContributors(contributors: readonly ContributorActivity[]): ContributorActivity[] {
  const seenLogins = new Set<string>();

  return contributors.filter((contributor) => {
    const normalizedLogin = contributor.login.trim().toLowerCase();
    if (!normalizedLogin || seenLogins.has(normalizedLogin)) return false;
    seenLogins.add(normalizedLogin);
    return true;
  });
}

export function rankContributors(contributors: readonly ContributorActivity[]): RankedContributor[] {
  return dedupeContributors(contributors).map((contributor, index) => ({ contributor, position: index + 1 }));
}
