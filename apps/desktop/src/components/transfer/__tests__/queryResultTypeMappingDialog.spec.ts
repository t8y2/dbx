// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, shallowRef, type App, type SetupContext } from "vue";
import { createI18n } from "vue-i18n";
import type { QueryResult } from "@/types/database";
import QueryResultTransferDialog from "../QueryResultTransferDialog.vue";

const { ddl, write, toast } = vi.hoisted(() => ({ ddl: vi.fn(), write: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ listSchemas: async () => ["ARCHIVE"], listTables: async () => [], executeQuery: ddl, executeInTransaction: write }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => {
    const connections = [
      { id: "src", db_type: "mysql" },
      { id: "dst", db_type: "dameng", default_schema: "ARCHIVE" },
      { id: "other", db_type: "dameng", default_schema: "ARCHIVE" },
    ];
    return { connections, getConfig: (id: string) => connections.find((item) => item.id === id), connectionIdentifierQuote: () => '"', ensureConnected: async () => {} };
  },
}));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("@/stores/productionSafetyStore", () => ({ useProductionSafetyStore: () => ({}) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "section", DialogHeader: "header", DialogTitle: "h2", DialogFooter: "footer", DialogContent: "div", DialogDescription: "p" }));
vi.mock("@/components/ui/searchable-select/SearchableSelect.vue", () => ({ default: () => null }));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: ({ modelValue }: { modelValue: string }, { emit }: SetupContext) => h("button", { id: "target", onClick: () => emit("update:modelValue", modelValue === "dst" ? "other" : "dst") }),
}));

let app: App;
let root: HTMLDivElement;
const result: QueryResult = {
  sourceLabel: "orders",
  columns: ["id", "payload"],
  column_types: ["int", "json"],
  rows: [[1, '{"city":"杭州"}']],
  affected_rows: 0,
  execution_time_ms: 0,
};

async function mount(full = result) {
  root = document.body.appendChild(document.createElement("div"));
  const open = ref(false);
  const preview = shallowRef(result);
  const loadResult = vi.fn(async () => full);
  ddl.mockResolvedValue({});
  app = createApp(() => h(QueryResultTransferDialog, { open: open.value, sourceConnectionId: "src", sourceDatabase: "shop", sourceDatabaseType: "mysql", result: preview.value, loadResult }));
  app.use(createI18n({ legacy: false, missingWarn: false, fallbackWarn: false }));
  app.mount(root);
  open.value = true;
  await nextTick();
  const button = (id: string) => root.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]');
  const target = root.querySelector<HTMLButtonElement>("#target")!;
  target.click();
  await vi.waitFor(() => expect(button("transfer-preview")?.disabled).toBe(false));
  const field = () => root.querySelector<HTMLSelectElement>("#transfer-type-1");
  function select(value: string) {
    const input = field()!;
    input.value = value;
    input.dispatchEvent(new Event("change"));
  }
  async function confirm() {
    select("JSON");
    button("transfer-preview")!.click();
    await nextTick();
    expect(root.querySelector('[data-testid="transfer-overview"]')?.textContent).toContain("2 · payload · json → JSON");
    button("transfer-preview-start")!.click();
    await nextTick();
    button("transfer-confirm")!.click();
  }
  return { root, preview, field, select, target, button, confirm, loadResult };
}

afterEach(() => {
  app.unmount();
  root.remove();
  vi.clearAllMocks();
});

it("clears the override on changing create mode, destination or result", async () => {
  const { root, field, select, target, preview } = await mount();
  const create = root.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  select("JSON");
  await nextTick();
  expect(field()?.value).toBe("JSON");
  create.click();
  await nextTick();
  expect(field()).toBeNull();
  create.click();
  await nextTick();
  expect(field()?.value).toBe("");
  select("JSON");
  await nextTick();
  expect(field()?.value).toBe("JSON");
  target.click();
  await nextTick();
  expect(field()?.value).toBe("");
  select("JSON");
  await nextTick();
  expect(field()?.value).toBe("JSON");
  preview.value = { ...result };
  await nextTick();
  expect(field()?.value).toBe("");
});

it("revokes the preview and pending confirmation when the mapping changes", async () => {
  const { button, select, loadResult } = await mount();
  button("transfer-preview")!.click();
  await nextTick();
  expect(button("transfer-preview-start")).not.toBeNull();
  select("JSON");
  await nextTick();
  expect(button("transfer-preview-start")).toBeNull();
  button("transfer-preview")!.click();
  await nextTick();
  button("transfer-preview-start")!.click();
  await nextTick();
  const confirm = button("transfer-confirm")!;
  select("");
  confirm.click();
  await nextTick();
  expect(button("transfer-confirm")).toBeNull();
  expect(loadResult).not.toHaveBeenCalled();
  expect(ddl).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it.each<[string, Partial<QueryResult>, string]>([
  ["renamed column", { columns: ["id", "other"] }, "grid.exportDatabaseIncomplete"],
  ["different type", { column_types: ["int", "text"] }, "grid.exportDatabaseIncomplete"],
  ["hidden column", { hidden_column_indexes: [1] }, "grid.exportDatabaseIncomplete"],
  ["invalid JSON after the preview", { rows: [...result.rows, [2, "invalid"]] }, "grid.exportDatabaseValueUnsupported"],
])("stops before CREATE TABLE on %s", async (_, changes, error) => {
  const { confirm } = await mount({ ...result, ...changes });
  await confirm();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(error, 6000));
  expect(ddl).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it("creates a JSON column and preserves large numbers and SQL NULL in the full result", async () => {
  const json = '{"id":9007199254740993}';
  const { confirm } = await mount({
    ...result,
    rows: [
      [1, json],
      [2, null],
    ],
  });
  await confirm();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(ddl).toHaveBeenCalledOnce();
  expect(ddl.mock.calls[0]![2]).toContain('"payload" JSON');
  const sql = write.mock.calls[0]![2].join("\n");
  expect(sql).toContain(json);
  expect(sql).toContain("VALUES (2, NULL)");
});
