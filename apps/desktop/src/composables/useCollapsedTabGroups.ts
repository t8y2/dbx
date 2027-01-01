import { ref, watch } from "vue";

export interface UseCollapsedTabGroupsOptions {
  /** Ids currently stored on this pane in the workspace. */
  storedIds: () => readonly string[];
  /** Writes are skipped until the saved workspace has been applied, so an empty pre-restore set cannot wipe it. */
  isWorkspaceLoaded: () => boolean;
  writeIds: (ids: string[]) => void;
  /** True only for the first caller after a workspace load; remounts get false. */
  consumeReveal: () => boolean;
}

export function useCollapsedTabGroups(options: UseCollapsedTabGroupsOptions) {
  const collapsedTabGroups = ref<Set<string>>(new Set(options.storedIds()));

  watch(collapsedTabGroups, (ids) => {
    if (options.isWorkspaceLoaded()) options.writeIds([...ids]);
  });

  /**
   * Call once the tab strip can resolve group ids. The workspace copy is the
   * session's source of truth, so a remounted tab bar picks up the user's
   * latest folds; only the load that just happened reveals the active tab.
   */
  function syncWithWorkspace(revealActiveTab: () => void) {
    const apply = () => {
      collapsedTabGroups.value = new Set(options.storedIds());
      if (options.consumeReveal()) revealActiveTab();
    };
    if (options.isWorkspaceLoaded()) apply();
    watch(
      options.isWorkspaceLoaded,
      (loaded) => {
        if (loaded) apply();
      },
      { flush: "post" },
    );
  }

  return { collapsedTabGroups, syncWithWorkspace };
}
