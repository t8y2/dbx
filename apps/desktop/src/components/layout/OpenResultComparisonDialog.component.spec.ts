// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryTab } from "@/types/database";
import { dataGridColumnLayoutScopeKey } from "@/lib/dataGrid/dataGridColumnLayoutStorage";
import { comparisonSources } from "./openResultComparison";
import OpenResultComparisonDialog from "./OpenResultComparisonDialog.vue";
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const wrapper = defineComponent({
    setup(_p, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return { Dialog: wrapper, DialogContent: wrapper, DialogTitle: wrapper, DialogHeader: wrapper };
});
const metadataLookup = vi.hoisted(() => vi.fn());
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ resolveResultMetadataForBatch: metadataLookup }) }));
vi.mock("@/components/grid/DataGrid.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { columnLayoutScopeKey: String, connectionId: String, database: String, schema: String, databaseActionsDisabled: Boolean, tableMeta: Object, sourceColumns: Array, queryDisplaySourceColumns: Array, sql: String },
      setup(props) {
        return () =>
          h(
            "div",
            {
              "data-loaded-only": props.databaseActionsDisabled,
              "data-live-connection": props.connectionId,
              "data-layout": props.columnLayoutScopeKey,
              "data-db": props.database,
              "data-schema": props.schema,
              "data-table": props.tableMeta?.tableName,
              "data-sources": props.sourceColumns?.join(),
              "data-display": JSON.stringify(props.queryDisplaySourceColumns),
              "data-sql": props.sql,
            },
            props.columnLayoutScopeKey?.split("\u0001")[0],
          );
      },
    }),
  };
});
it("compares two independent sources, excluding the other side and retaining loaded-only mode", async () => {
  const host = document.createElement("div");
  const tabs = shallowRef(["dev", "qa", "prod"].map((id, i) => ({ id, connectionId: id, title: "query", database: "sales", mode: "query", result: { columns: ["id"], rows: [[i]], affected_rows: 0, execution_time_ms: 1, has_more: false } }) as QueryTab));
  tabs.value[2]!.tableMeta = { tableName: "customers", columns: [], primaryKeys: [] };
  tabs.value[2]!.schema = "reports";
  tabs.value[2]!.sql = "select user_id as id from customers";
  tabs.value[2]!.querySourceColumns = ["user_id"];
  tabs.value[2]!.queryDisplaySourceColumns = [{ sourceKey: "c", sourceColumn: "user_id", tableName: "customers" }];
  const sources = comparisonSources(tabs.value).map((s) => ({
    ...s,
    connectionName: s.location.connectionId,
  }));
  const onClose = vi.fn();
  const app = createApp({ render: () => h(OpenResultComparisonDialog, { sources, pair: [0, 1], tabs: tabs.value, onClose }) });
  app.use(i18n).mount(host);
  try {
    const [left, right] = host.querySelectorAll("select");
    expect(left!.options[1]?.disabled).toBe(true);
    expect(right!.options[0]?.disabled).toBe(true);
    right!.value = "2";
    right!.dispatchEvent(new Event("change"));
    await nextTick();
    expect(left!.options[2]?.disabled).toBe(true);
    expect(left!.options[1]?.disabled).toBe(false);
    await nextTick();
    const rightGrid = host.querySelectorAll("[data-loaded-only=true]")[1]!;
    expect(rightGrid.getAttribute("data-db")).toBe("sales");
    expect(rightGrid.getAttribute("data-schema")).toBe("reports");
    expect(rightGrid.getAttribute("data-table")).toBe("customers");
    expect(rightGrid.getAttribute("data-sources")).toBe("user_id");
    expect(rightGrid.getAttribute("data-display")).toContain("user_id");
    expect(rightGrid.getAttribute("data-sql")).toBe(tabs.value[2]!.sql);
    expect(host.querySelector("[data-live-connection]")).toBeNull();
    expect(rightGrid.getAttribute("data-layout")).toBe(dataGridColumnLayoutScopeKey({ connectionId: "prod", database: "sales", schema: "reports", context: "results", columns: ["id"], sourceColumns: ["user_id"], tableName: "customers" }));
    expect(metadataLookup).not.toHaveBeenCalled();
    expect([...host.querySelectorAll("[data-loaded-only=true]")].map((el) => el.textContent)).toEqual(["dev", "prod"]);
    tabs.value = [tabs.value[0]!, tabs.value[2]!];
    await nextTick();
    expect(onClose).not.toHaveBeenCalled();
    expect(left!.options[1]?.disabled).toBe(true);
    tabs.value = [tabs.value[0]!];
    await nextTick();
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    app.unmount();
  }
});

it("closes before displaying a selected source after a mask is added, keeping history and field comparison distinct", async () => {
  const host = document.createElement("div");
  const active = {
    id: "tab",
    mode: "query",
    connectionId: "dev",
    database: "sales",
    title: "Sales",
    result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
    activeResultRunId: "current",
    resultRuns: [{ id: "history", title: "Earlier", sql: "select id from users", result: { columns: ["id"], rows: [[2]], affected_rows: 0, execution_time_ms: 1, sourceExecutionTarget: { connectionId: "qa", database: "previous" } } }],
  } as QueryTab;
  const sources = comparisonSources([active]).map((s) => ({ ...s, connectionName: s.location.connectionId }));
  const masks = shallowRef(new Set<string>());
  const onClose = vi.fn();
  const app = createApp({ render: () => h(OpenResultComparisonDialog, { sources, pair: [0, 1], tabs: [active], masks: masks.value, onClose }) });
  app.use(i18n).mount(host);
  try {
    expect(host.textContent).toContain(i18n.global.t("tabs.viewResultsSideBySide"));
    expect(host.textContent).not.toContain(i18n.global.t("tabs.compareQueryTabs"));
    expect(host.querySelectorAll("select")[1]!.title).toContain("Earlier");
    expect(host.querySelectorAll("select")[1]!.title).toContain("previous");
    masks.value = new Set(["unrelated::db::::users::id"]);
    await nextTick();
    expect(onClose).not.toHaveBeenCalled();
    masks.value = new Set(["qa::previous::::users::id"]);
    await nextTick();
    expect(onClose).toHaveBeenCalledOnce();
    expect(host.querySelector("[data-loaded-only]")).toBeNull();
  } finally {
    app.unmount();
  }
});
