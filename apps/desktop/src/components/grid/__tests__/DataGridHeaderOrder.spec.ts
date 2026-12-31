// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import { useDataGridExport } from "@/composables/useDataGridExport";
import DataGrid from "../DataGrid.vue";

it("keeps the table ORDER BY intact on Shift-click while database sorting is unavailable", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridOrderByVisible: true });
  const disabled = ref(false);
  const result: QueryResult = { columns: ["dept", "id"], rows: [[1, 2]], affected_rows: 0, execution_time_ms: 1 };
  const tableMeta = { database: "db", tableName: "orders", columns: result.columns.map((name) => ({ name, data_type: "int", is_nullable: false, column_default: null, is_primary_key: name === "id", extra: null })), primaryKeys: ["id"] };
  const onSort = vi.fn(),
    onExecuteSql = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        context: "table-data",
        databaseType: "mysql",
        result,
        tableMeta,
        database: "db",
        initialOrderByInput: "dept ASC, id DESC",
        databaseActionsDisabled: disabled.value,
        onExecuteSql,
        onSort,
      }),
    ),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    const trigger = () => host.querySelector<HTMLButtonElement>(".data-grid-header-cell button[aria-haspopup=menu]")!;
    expect(trigger().textContent).toContain("1↑");
    disabled.value = true;
    await nextTick();
    expect(trigger().textContent).not.toContain("1↑");
    trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await nextTick();
    expect(onSort).not.toHaveBeenCalled();
    expect(onExecuteSql).not.toHaveBeenCalled();
    disabled.value = false;
    await nextTick();
    expect(trigger().textContent).toContain("1↑");
  } finally {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
  }
});

vi.mock("@/composables/useDataGridExport", async (original) => {
  const module = await original<typeof import("@/composables/useDataGridExport")>();
  return { ...module, useDataGridExport: vi.fn(module.useDataGridExport) };
});

it("restores the full structured order, extends it via Shift and exports the same keys in order", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridOrderByVisible: true });
  const result: QueryResult = { columns: ["dept", "id", "amount"], rows: [[1, 2, 3]], affected_rows: 0, execution_time_ms: 1 };
  const tableMeta = { database: "db", tableName: "orders", columns: result.columns.map((name) => ({ name, data_type: "int", is_nullable: false, column_default: null, is_primary_key: name === "id", extra: null })), primaryKeys: ["id"] };
  const onSort = vi.fn(),
    onExecuteSql = vi.fn();
  const stored = ref("`dept` ASC, `id` DESC");
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        context: "table-data",
        cacheKey: "restored-tab",
        databaseType: "mysql",
        result,
        tableMeta,
        database: "db",
        sortColumn: "dept",
        sortColumnIndex: 0,
        sortDirection: "asc",
        sortMode: "database",
        initialStructuredOrderByInput: stored.value,
        "onUpdate:structuredOrderByInput": (value: string) => (stored.value = value),
        onExecuteSql,
        onSort,
      }),
    ),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    const exported = vi.mocked(useDataGridExport).mock.calls.at(-1)![0].orderBy;
    const trigger = (index: number) => host.querySelectorAll<HTMLButtonElement>(".data-grid-header-cell button[aria-haspopup=menu]")[index]!;
    const shift = (index: number) => trigger(index).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(exported.value).toBe("`dept` ASC, `id` DESC");
    expect(trigger(1).textContent).toContain("2↓");
    shift(2);
    await nextTick();
    expect(trigger(2).textContent).toContain("3↑");
    expect(onSort).toHaveBeenCalledTimes(1);
    expect(exported.value).toBe("`dept` ASC, `id` DESC, `amount` ASC");
    expect(onSort.mock.calls[0]![5]).toBe(exported.value);
    expect(stored.value).toBe(exported.value);
    shift(1);
    await nextTick();
    expect(trigger(1).textContent).toContain("2↑");
    expect(exported.value).toBe("`dept` ASC, `id` ASC, `amount` ASC");
    expect(onSort.mock.calls[1]![5]).toBe(exported.value);
    expect(stored.value).toBe(exported.value);
    trigger(2).click();
    await nextTick();
    const reverse = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((item) => item.textContent?.includes(i18n.global.t("grid.sortToggleKey")));
    expect(reverse).toBeTruthy();
    reverse!.click();
    await nextTick();
    expect(exported.value).toBe("`dept` ASC, `id` ASC, `amount` DESC");
    expect(onSort.mock.calls[2]![5]).toBe(exported.value);
    expect(onExecuteSql).not.toHaveBeenCalled();
  } finally {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
  }
});

it.each([true, false])("respects complex expressions and ORDER BY visibility on Shift-click (visible=%s)", async (visible) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridOrderByVisible: visible });
  const result: QueryResult = { columns: ["dept", "id"], rows: [[1, 2]], affected_rows: 0, execution_time_ms: 1 };
  const tableMeta = { database: "db", tableName: "orders", columns: result.columns.map((name) => ({ name, data_type: "int", is_nullable: false, column_default: null, is_primary_key: name === "id", extra: null })), primaryKeys: ["id"] };
  const onSort = vi.fn();
  const expression = ref("");
  const toast = useToast();
  toast.dismissToast();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "table-data", databaseType: "mysql", result, tableMeta, database: "db", cacheKey: "guard-" + visible, initialOrderByInput: expression.value, onExecuteSql: vi.fn(), onSort })))
    .use(pinia)
    .use(i18n);
  app.mount(host);
  try {
    await nextTick();
    if (visible) {
      expression.value = "lower(dept) ASC";
      await nextTick();
      expect(vi.mocked(useDataGridExport).mock.calls.at(-1)![0].orderBy.value).toBe(expression.value);
    }
    host.querySelector<HTMLButtonElement>(".data-grid-header-cell button[aria-haspopup=menu]")!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await nextTick();
    if (visible) {
      expect(onSort).not.toHaveBeenCalled();
      expect(toast.message.value).toBe(i18n.global.t("grid.sortBuilderComplexOrder"));
    } else {
      expect(onSort).toHaveBeenCalledOnce();
      expect(onSort.mock.calls[0]!.slice(0, 3)).toEqual(["dept", 0, "asc"]);
      expect(onSort.mock.calls[0]![5]).toBe("`dept` ASC");
    }
  } finally {
    toast.dismissToast();
    app.unmount();
    host.remove();
    setActivePinia(undefined);
  }
});
