import { effectScope, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { isLoadingStructurePreview, showStructurePreviewDialog, structurePreviewDdlPreferences, structurePreviewError, structurePreviewSql } from "@/components/sidebar/sidebarTreeDialogState";
import { useSidebarTreeExportRuntime } from "@/composables/useSidebarTreeExportRuntime";
import type { TreeNode } from "@/types/database";

const getTableDdl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ getTableDdl }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({}) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/i18n", () => ({ default: { install() {} } }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("reloads the captured Oracle table when storage changes, independently of supporting indexes (#17728)", async () => {
  const scope = effectScope();
  const table: TreeNode = { id: "a", type: "table", label: "A", connectionId: "c", database: "db", schema: "APP" };
  const activeNode = shallowRef(table);
  const connectionStore = { ensureConnected: vi.fn(), getConfig: () => ({ db_type: "oracle" }), treeNodes: [table], selectedTreeNodeIds: [] };
  const settingsStore = { editorSettings: { includeDdlStorage: false, compactDdlSql: true, separateDdlIndexes: false } };
  const runtime = scope.run(() => useSidebarTreeExportRuntime({ activeNode, connectionStore: connectionStore as never, settingsStore: settingsStore as never, acceptedSelectionIds: () => null }))!;
  // Portable metadata has already lost the table and ordinary index attributes. A detached PK is fetched separately.
  getTableDdl.mockImplementation(async (_id, _db, _schema, name, _type, _catalog, portable, _exact, separate) => {
    const pk = separate ? `CREATE UNIQUE INDEX pk ON ${name}(id) PCTFREE 12;` : "";
    return `CREATE TABLE ${name}(id NUMBER)${portable ? "" : " PCTFREE 11"};\nCREATE INDEX ix ON ${name}(id)${portable ? "" : " PCTFREE 13"};\n${pk}`;
  });
  try {
    await runtime.exportStructure();
    activeNode.value = { ...table, id: "b", label: "B" };
    for (const [includeDdlStorage, separateDdlIndexes] of [
      [false, false],
      [true, false],
      [true, true],
      [false, true],
    ] as const) {
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage, separateDdlIndexes };
      await nextTick();
      await vi.waitFor(() => expect(isLoadingStructurePreview.value).toBe(false));
      expect(structurePreviewError.value).toBe("");
      expect(getTableDdl).toHaveBeenLastCalledWith("c", "db", "APP", "A", undefined, undefined, !includeDdlStorage, ...(separateDdlIndexes ? [undefined, true, "APP"] : []));
      expect(structurePreviewSql.value.match(/PCTFREE \d+/g) ?? []).toEqual(includeDdlStorage ? ["PCTFREE 11", "PCTFREE 13", ...(separateDdlIndexes ? ["PCTFREE 12"] : [])] : []);
    }
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, compactDdlSql: false };
    await nextTick();
    expect(getTableDdl).toHaveBeenCalledTimes(4);
  } finally {
    showStructurePreviewDialog.value = false;
    scope.stop();
  }
});
