// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { useNavigationTargets } from "@/composables/useNavigationTargets";

const { openObjectSourceTabPending, openData } = vi.hoisted(() => ({ openObjectSourceTabPending: vi.fn(), openData: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: (id: string) => (id === "legacy" ? { db_type: "sqlserver", driver_profile: "sqlserver-legacy" } : { db_type: id }) }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ openObjectSourceTabPending }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({}) }));
vi.mock("@/composables/useSidebarDataOpenRuntime", () => ({ useSidebarDataOpenRuntime: () => ({ openData }) }));

describe("source search navigation", () => {
  it("opens the exact view source in read mode and never falls through to data for stale hits", async () => {
    const showDatabaseSearchDialog = { value: true };
    const { openDatabaseSearchTarget } = useNavigationTargets({ showDatabaseSearchDialog, showDiagramDialog: { value: false }, showFieldLineageDialog: { value: false } });
    const hit = { connectionId: "sqlserver", database: "Orders", schema: "sales", tableName: "a.b", sourceKind: "VIEW", searchScope: "source" } as const;
    await openDatabaseSearchTarget(hit);
    expect(showDatabaseSearchDialog.value).toBe(false);
    expect(openObjectSourceTabPending).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "sqlserver", database: "Orders", schema: "sales", initialEditing: false, request: { name: "a.b", objectType: "VIEW" } }));
    await openDatabaseSearchTarget({ ...hit, sourceKind: undefined });
    await openDatabaseSearchTarget({ ...hit, connectionId: "mysql" });
    await openDatabaseSearchTarget({ ...hit, connectionId: "legacy" });
    await openDatabaseSearchTarget({ ...hit, schema: undefined });
    expect(openObjectSourceTabPending).toHaveBeenCalledTimes(1);
    expect(openData).not.toHaveBeenCalled();
  });
});
