import { computed, isReactive, ref, shallowRef, type ShallowRef } from "vue";
import { expect, test, vi } from "vitest";
import { createSidebarTableCommentUpdates } from "@/lib/sidebar/sidebarTableCommentUpdates";
import type { TableInfo } from "@/types/database";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";

const compiled = compileConnectionTreeTestScript(["localTableSearchResults", "localTableSearchScopes", "localTableCommentUpdates", "localTableSearchRequestRevisions", "loadLocalTableSearchResults"]);

test("a local search tracks the current snapshot without subscribing to each table", async () => {
  const first = Array.from({ length: 1000 }, (_, i) => ({ name: "table_" + i, table_type: "TABLE" }));
  const replacement = [{ name: "new_table", table_type: "TABLE" }];
  let finishSlow!: (rows: typeof first) => void;
  const slow = new Promise<typeof first>((resolve) => {
    finishSlow = resolve;
  });
  const store = {
    sidebarTableSearchQueries: { group: "table" },
    ensureSidebarTableSearchIndex: vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(slow).mockResolvedValueOnce(replacement),
  };
  const { results, refresh } = new Function("ref", "shallowRef", "store", "createSidebarTableCommentUpdates", compiled + "\nreturn { results: localTableSearchResults, refresh: () => loadLocalTableSearchResults('group', true, undefined, {connectionId:'conn', database:'db'}) };")(
    ref,
    shallowRef,
    store,
    createSidebarTableCommentUpdates,
  ) as {
    results: ShallowRef<Record<string, TableInfo[] | null>>;
    refresh: () => Promise<void>;
  };
  const names = computed(() => results.value.group?.map((entry) => entry.name));
  expect(names.value).toBeUndefined();
  await refresh();
  expect(names.value).toHaveLength(1000);
  expect(isReactive(results.value.group?.[0])).toBe(false);
  const pending = refresh();
  await refresh();
  expect(names.value).toEqual(["new_table"]);
  finishSlow(first);
  await pending;
  expect(names.value).toEqual(["new_table"]);
});
