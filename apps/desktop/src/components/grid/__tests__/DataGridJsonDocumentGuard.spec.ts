// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

vi.mock("../DataGridJsonDocumentDialog.vue", () => ({ __esModule: true, default: { template: "<div/>", inheritAttrs: false } }));

it.each(["insert", "update"] as const)("guards JSON %s both on open and on submit while another row is edited", async (mode) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const loading = shallowRef(false);
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const submit = vi.fn(async () => {});
  const editor = vi.fn(() => ({ mode, breadcrumb: ["people"], submit }));
  const result: QueryResult = {
    columns: ["_id", "name"],
    rows: [
      ["a", "Ada"],
      ["b", "Bob"],
    ],
    has_more: false,
    affected_rows: 0,
    execution_time_ms: 0,
  };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        context: "results",
        databaseType: "mongodb",
        result,
        loading: loading.value,
        editable: true,
        mongoCollectionGrid: true,
        customSaveHandler: { supportsInsert: true, save: async () => {} },
        jsonDocumentEditor: editor,
      }),
    ),
  );
  app.use(pinia).use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  await nextTick();
  grid.value!.selectRow(0);
  const { setupState: state } = grid.value!.$ as unknown as {
    setupState: {
      openEditRowDialog(): void;
      handleAddRowMenuSelect(value: string): Promise<void>;
      submitJsonDocumentDialog(text: string): Promise<void>;
      editingCell: { rowId: number; col: number } | null;
      editValue: string;
      applyCellValue(rowId: number, col: number, value: string): void;
    };
  };
  const open = () => (mode === "insert" ? state.handleAddRowMenuSelect("insert-json") : state.openEditRowDialog());
  await open();
  expect(editor).toHaveBeenCalledExactlyOnceWith(mode === "insert" ? undefined : 0);
  const checkBlocked = async () => {
    await expect(state.submitJsonDocumentDialog("{}")).rejects.toThrow(i18n.global.t("grid.jsonDocumentReopen"));
    await open();
    expect(editor).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  };
  loading.value = true;
  await nextTick();
  await checkBlocked();
  loading.value = false;
  await nextTick();
  state.editingCell = { rowId: 1, col: 1 };
  state.editValue = "draft";
  expect(grid.value!.hasPendingDataEditorDraft).toBe(true);
  await checkBlocked();
  state.editingCell = null;
  state.applyCellValue(1, 1, "pending");
  expect(grid.value!.hasPendingChanges).toBe(true);
  await checkBlocked();
});
