// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App, type ComponentPublicInstance } from "vue";
import { createI18n } from "vue-i18n";
import type { QueryResult } from "@/types/database";
import QueryResultTransferDialog from "../QueryResultTransferDialog.vue";

const { write, toast } = vi.hoisted(() => ({ write: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ listDatabases: async () => [{ name: "main" }], listTables: async () => [], executeInTransaction: write }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connections: [],
    getConfig: (id: string) => ({ id, db_type: "sqlite" }),
    connectionIdentifierQuote: () => '"',
    ensureConnected: async () => {},
  }),
}));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({}) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: () => null, DialogHeader: "header", DialogTitle: "h2", DialogFooter: "footer", DialogContent: "div", DialogDescription: "p" }));

let app: App;
const result = {
  columns: ["env", "env", "hidden"],
  column_types: ["text", "text", "text"],
  hidden_column_indexes: [2],
  rows: [
    ["test", "test", "test"],
    ["x", "testing", "x"],
    ["x", null, "x"],
  ],
} as QueryResult;

async function mount(full = result) {
  const dialog = ref<ComponentPublicInstance>();
  app = createApp(() => h(QueryResultTransferDialog, { ref: dialog, open: true, sourceConnectionId: "src", sourceDatabase: "shop", result, loadResult: async () => full }));
  app.use(createI18n({ legacy: false, missingWarn: false, fallbackWarn: false }));
  app.mount(document.createElement("div"));
  const state = (dialog.value as unknown as { $: { setupState: Record<string, any> } }).$.setupState;
  state.targetConnectionId = "dst";
  state.targetTable = "orders";
  await vi.waitFor(() => expect(state.canTransfer).toBe(true));
  state.replacementIndex = 1;
  state.replacementFrom = "test";
  state.replacementTo = "prod's";
  await nextTick();
  return state;
}

afterEach(() => {
  app.unmount();
  vi.clearAllMocks();
});

it("replaces only an exact string in the selected result column before SQL escaping", async () => {
  const state = await mount();
  state.showReview("confirm");
  state.confirmTransfer();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  const sql = write.mock.calls[0]![2].join("\n");
  expect(sql).toContain("('test', 'prod''s')");
  expect(sql).toContain("('x', 'testing')");
  expect(sql).toContain("('x', NULL)");
  expect(result.rows[0]?.[1]).toBe("test");
});

it("revokes confirmation on edits and refuses to write against a different result shape", async () => {
  const state = await mount({ ...result, columns: ["env", "other", "hidden"] });
  state.showReview("confirm");
  state.replacementTo = "live";
  expect(state.reviewOpen).toBe(false);
  state.showReview("confirm");
  state.confirmTransfer();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("grid.exportDatabaseIncomplete", 6000));
  expect(write).not.toHaveBeenCalled();
});

it("offers only visible text fields and restores unmodified output when deselected", async () => {
  const state = await mount();
  expect(state.replacementColumns.map((item: { index: number }) => item.index)).toEqual([0, 1]);
  state.replacementTo = "";
  expect(state.canTransfer).toBe(false);
  state.replacementIndex = -1;
  state.showReview("confirm");
  state.confirmTransfer();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(write.mock.calls[0]![2].join("\n")).toContain("('test', 'test')");
});
