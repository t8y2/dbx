export const TAB_CLOSE_JUMP_SCOPES = ["group", "all"] as const;
export type TabCloseJumpScope = (typeof TAB_CLOSE_JUMP_SCOPES)[number];
export const DEFAULT_TAB_CLOSE_JUMP_SCOPE: TabCloseJumpScope = "all";

export function normalizeTabCloseJumpScope(value: unknown): TabCloseJumpScope {
  return TAB_CLOSE_JUMP_SCOPES.includes(value as TabCloseJumpScope) ? (value as TabCloseJumpScope) : DEFAULT_TAB_CLOSE_JUMP_SCOPE;
}

/**
 * Picks the next active tab after closing the active tab in a pane.
 * `ownerTabIdsBefore` is the pane's tab order before removal; `tabsById` holds
 * the remaining tabs. Group scope only considers the closed tab's group and
 * falls back to the whole pane when that group has no tabs left.
 */
export function resolveCloseTabNextActiveId<T extends { id: string }>(closingTab: T, tabsById: ReadonlyMap<string, T>, ownerTabIdsBefore: readonly string[], history: readonly string[], scope: TabCloseJumpScope, groupKeyOf: (tab: T) => string): string | null {
  const closingIndex = ownerTabIdsBefore.indexOf(closingTab.id);
  const remainingOwnerIds = ownerTabIdsBefore.filter((id) => id !== closingTab.id && tabsById.has(id));
  const pick = (candidateIds: readonly string[]): string | null => {
    if (candidateIds.length === 0) return null;
    const candidateSet = new Set(candidateIds);
    const recent = history.filter((id) => id !== closingTab.id && candidateSet.has(id));
    if (recent.length > 0) return recent[recent.length - 1]!;
    const ordered = ownerTabIdsBefore.filter((id) => candidateSet.has(id));
    return ordered[Math.min(Math.max(closingIndex, 0), ordered.length - 1)] ?? null;
  };

  if (scope === "group") {
    const closingGroupKey = groupKeyOf(closingTab);
    const groupCandidates = remainingOwnerIds.filter((id) => {
      const tab = tabsById.get(id);
      return tab !== undefined && groupKeyOf(tab) === closingGroupKey;
    });
    const groupPick = pick(groupCandidates);
    if (groupPick !== null) return groupPick;
  }
  return pick(remainingOwnerIds);
}
