import { effectScope, nextTick, reactive, ref } from "vue";
import { describe, expect, it } from "vitest";
import { useCollapsedTabGroups } from "@/composables/useCollapsedTabGroups";
import { createCollapsedTabGroupRevealTracker, writeCollapsedTabGroupIds, type PersistedEditorGroup } from "@/lib/app/openTabsPersistence";

const ACTIVE_GROUP = "regular:connection:active";
const OTHER_GROUP = "regular:connection:other";

function createWorkspace(collapsedTabGroupIds?: string[]) {
  const pane = reactive<PersistedEditorGroup>({ id: "main", tabIds: ["a"], activeTabId: "a", ...(collapsedTabGroupIds ? { collapsedTabGroupIds } : {}) });
  const loaded = ref(false);
  const reveals = createCollapsedTabGroupRevealTracker();
  return {
    pane,
    loaded,
    finishLoad() {
      reveals.arm([pane]);
      loaded.value = true;
    },
    reveals,
  };
}

/** Mounts one tab bar instance; stopping the returned scope is the unmount. */
function mountTabBar(workspace: ReturnType<typeof createWorkspace>) {
  const scope = effectScope();
  let reveals = 0;
  const state = scope.run(() => {
    const result = useCollapsedTabGroups({
      storedIds: () => workspace.pane.collapsedTabGroupIds ?? [],
      isWorkspaceLoaded: () => workspace.loaded.value,
      writeIds: (ids) => writeCollapsedTabGroupIds(workspace.pane, ids),
      consumeReveal: () => workspace.reveals.consume(workspace.pane.id),
    });
    result.syncWithWorkspace(() => {
      reveals += 1;
      const next = new Set(result.collapsedTabGroups.value);
      next.delete(ACTIVE_GROUP);
      result.collapsedTabGroups.value = next;
    });
    return result;
  })!;
  return { ...state, scope, revealCount: () => reveals };
}

describe("useCollapsedTabGroups", () => {
  it("writes collapse changes to the workspace only after it has loaded", async () => {
    const workspace = createWorkspace();
    const tabBar = mountTabBar(workspace);

    tabBar.collapsedTabGroups.value = new Set([OTHER_GROUP]);
    await nextTick();
    expect(workspace.pane.collapsedTabGroupIds).toBeUndefined();

    workspace.finishLoad();
    await nextTick();
    tabBar.collapsedTabGroups.value = new Set([OTHER_GROUP]);
    await nextTick();
    expect(workspace.pane.collapsedTabGroupIds).toEqual([OTHER_GROUP]);

    tabBar.collapsedTabGroups.value = new Set();
    await nextTick();
    expect(workspace.pane).not.toHaveProperty("collapsedTabGroupIds");
  });

  it("restores saved folds after a restart and keeps the active tab's group open", async () => {
    const workspace = createWorkspace([ACTIVE_GROUP, OTHER_GROUP]);
    const tabBar = mountTabBar(workspace);

    workspace.finishLoad();
    await nextTick();

    expect([...tabBar.collapsedTabGroups.value]).toEqual([OTHER_GROUP]);
    expect(tabBar.revealCount()).toBe(1);
    expect(workspace.pane.collapsedTabGroupIds).toEqual([OTHER_GROUP]);
  });

  it("restores a snapshot without collapsed ids fully expanded", async () => {
    const workspace = createWorkspace();
    const tabBar = mountTabBar(workspace);

    workspace.finishLoad();
    await nextTick();

    expect(tabBar.collapsedTabGroups.value.size).toBe(0);
    expect(tabBar.revealCount()).toBe(0);
  });

  it("keeps a fold made this session when the tab bar is rebuilt", async () => {
    const workspace = createWorkspace([OTHER_GROUP]);
    const first = mountTabBar(workspace);
    workspace.finishLoad();
    await nextTick();
    expect(first.revealCount()).toBe(1);

    first.collapsedTabGroups.value = new Set([...first.collapsedTabGroups.value, ACTIVE_GROUP]);
    await nextTick();
    expect(workspace.pane.collapsedTabGroupIds).toEqual([ACTIVE_GROUP, OTHER_GROUP]);

    // Opening or closing the plugin workbench recreates the editor group.
    first.scope.stop();
    const rebuilt = mountTabBar(workspace);
    await nextTick();

    expect(rebuilt.revealCount()).toBe(0);
    expect([...rebuilt.collapsedTabGroups.value].sort()).toEqual([ACTIVE_GROUP, OTHER_GROUP]);
    expect(workspace.pane.collapsedTabGroupIds).toEqual([ACTIVE_GROUP, OTHER_GROUP]);
    rebuilt.scope.stop();
  });
});
