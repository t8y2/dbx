// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import type { DatabaseType, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function mountBlob(value: string | null, type = "BLOB", databaseType: DatabaseType = "oracle", editable = true) {
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(api, "buildDataGridContextFilterCondition").mockResolvedValue(undefined);
  const pinia = createPinia();
  setActivePinia(pinia);
  const result: QueryResult = { columns: ["ID", "PAYLOAD"], rows: [[1, value]], column_types: ["NUMBER", type], affected_rows: 0, execution_time_ms: 1 };
  const tableMeta = { tableName: "ORDERS", primaryKeys: ["ID"], columns: result.columns.map((name, index) => ({ name, data_type: index === 0 ? "NUMBER" : type, is_nullable: true, is_primary_key: index === 0 })) };
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "table-data", result, databaseType, tableMeta, editable })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const state = (
    grid.value!.$ as unknown as {
      setupState: {
        showCellDetails: (row: number, col: number) => void;
        detailEditValue: string;
        commitValueEditorEdit: () => void;
        cancelValueEditorEdit: () => void;
        dirtyRows: Map<number, Map<number, unknown>>;
      };
    }
  ).setupState;
  state.showCellDetails(0, 1);
  await vi.dynamicImportSettled();
  await nextTick();
  const convert = host.querySelector<HTMLButtonElement>("button[data-blob-text-to-hex]");
  return { state, convert, result };
}

it.each([null, "0x00ff"])("encodes literal Base64 text only on request without writing through the draft (%s)", async (original) => {
  const { state, convert, result } = await mountBlob(original);
  expect(convert).not.toBeNull();
  expect(convert!.disabled).toBe(true);
  state.detailEditValue = "JVBERi0= 中😃";
  await nextTick();
  convert!.click();
  convert!.click();
  await nextTick();
  const hex = "0x4a5642455269303d20e4b8adf09f9883";
  expect(state.detailEditValue).toBe(hex);
  expect(convert!.disabled).toBe(true);
  expect(state.dirtyRows.size).toBe(0);
  state.commitValueEditorEdit();
  expect(state.dirtyRows.get(0)?.get(1)).toBe(hex);
  expect(result.rows[0]![1]).toBe(original);
});

it("cancels a conversion and preserves direct hexadecimal edits", async () => {
  const { state, convert } = await mountBlob("0x00ff");
  state.detailEditValue = "0x4142";
  await nextTick();
  convert!.click();
  expect(state.detailEditValue).toBe("0x307834313432");
  state.cancelValueEditorEdit();
  expect(state.detailEditValue).toBe("0x00ff");
  expect(state.dirtyRows.size).toBe(0);
  state.detailEditValue = "0x4142";
  state.commitValueEditorEdit();
  expect(state.dirtyRows.get(0)?.get(1)).toBe("0x4142");
});

it("keeps the existing UTF-8 text path from encoding twice", async () => {
  const { state, convert } = await mountBlob("0x4142");
  expect(convert).toBeNull();
  expect(state.detailEditValue).toBe("AB");
  state.detailEditValue = "中文";
  state.commitValueEditorEdit();
  expect(state.dirtyRows.get(0)?.get(1)).toBe("0xe4b8ade69687");
});

it("rejects oversized UTF-8 bytes without replacing the original draft", async () => {
  const { state, convert } = await mountBlob(null);
  const draft = "中".repeat(5600000);
  state.detailEditValue = draft;
  await nextTick();
  convert!.click();
  expect(state.detailEditValue).toBe(draft);
  expect(state.dirtyRows.size).toBe(0);
});

it.each([
  ["oracle", "BLOB", false],
  ["oracle", "CLOB", true],
  ["oracle", "RAW(16)", true],
  ["mysql", "BLOB", true],
] as const)("does not offer conversion for %s %s (editable: %s)", async (databaseType, type, editable) => {
  const { convert } = await mountBlob(null, type, databaseType, editable);
  expect(convert).toBeNull();
});

it("preserves literal text bytes for OceanBase in Oracle mode", async () => {
  const { state, convert } = await mountBlob("0x00ff", "BLOB", "oceanbase-oracle");
  state.detailEditValue = "QQ==";
  await nextTick();
  expect(convert).not.toBeNull();
  convert!.click();
  state.commitValueEditorEdit();
  expect(state.dirtyRows.get(0)?.get(1)).toBe("0x51513d3d");
});
