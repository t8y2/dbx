// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

vi.mock("@/components/grid/DataGridQueryControls.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      inheritAttrs: false,
      emits: ["update:whereInput"],
      setup(_props, { emit }) {
        return () => h("button", { "data-type-where": "", onClick: () => emit("update:whereInput", "WHERE id = 2;") });
      },
    }),
  };
});

it("drafts the visible WHERE without executing it and scopes projection history to the table database", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  useConnectionStore().connections = [{ id: "conn", db_type: "mysql" } as ConnectionConfig];
  const result: QueryResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
  const onExecuteSql = vi.fn();
  const database = ref("primary");
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        context: "table-data",
        connectionId: "conn",
        database: "fallback",
        databaseType: "mysql",
        result,
        tableMeta: { database: database.value, tableName: "orders", columns: [], primaryKeys: ["id"] },
        initialWhereInput: "id = 1",
        onExecuteSql,
      }),
    ),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    host.querySelector<HTMLButtonElement>("[data-type-where]")!.click();
    const input = host.querySelector<HTMLInputElement>("form input[list]")!;
    input.value = "COUNT(1)";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTick();
    expect(store.tabs.at(-1)).toMatchObject({ database: "primary", mode: "query", sql: "SELECT COUNT(1) FROM `orders` WHERE id = 2" });
    expect(onExecuteSql).not.toHaveBeenCalled();
    expect(host.querySelector("form datalist option")?.getAttribute("value")).toBe("COUNT(1)");
    database.value = "secondary";
    await nextTick();
    expect(input.value).toBe("");
    expect(host.querySelector("form datalist option")).toBeNull();
  } finally {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
  }
});

it.each(["mysql", "postgres"] as const)("only creates qualified MySQL drafts once on Enter without a filter (%s)", async (databaseType) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ generateSqlIncludeDatabaseName: true });
  useConnectionStore().connections = [{ id: "conn", db_type: databaseType } as ConnectionConfig];
  const store = useQueryStore();
  const result: QueryResult = { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "table-data", connectionId: "conn", database: "fallback", databaseType, result, onExecuteSql: vi.fn(), tableMeta: { database: "sales", tableName: "orders", columns: [], primaryKeys: ["id"] } })))
    .use(pinia)
    .use(i18n);
  app.mount(host);
  try {
    await nextTick();
    const input = host.querySelector<HTMLInputElement>("form input[list]");
    if (databaseType !== "mysql") {
      expect(input).toBeNull();
      return;
    }
    const before = store.tabs.length;
    for (const value of ["; ;", "id; ; "]) {
      input!.value = value;
      input!.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await nextTick();
    }
    expect(store.tabs).toHaveLength(before + 1);
    expect(store.tabs.at(-1)?.sql).toBe("SELECT id FROM `sales`.`orders`");
    expect(host.querySelector("form datalist option")?.getAttribute("value")).toBe("id");
  } finally {
    app.unmount();
    host.remove();
    setActivePinia(undefined);
  }
});
