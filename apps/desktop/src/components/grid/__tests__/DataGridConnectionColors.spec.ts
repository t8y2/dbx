// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { dataGridConnectionColors, resolveDataGridPaintTheme } from "@/lib/dataGrid/dataGridPaintTheme";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

it.each([
  ["table-data", "dom"],
  ["results", "canvas"],
] as const)("updates %s grid colors with the displayed database, independent of the sidebar badge and tabs (%s)", async (context, dataGridRenderMode) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  settings.updateEditorSettings({ dataGridRenderMode, colorizeConnectionTabs: false, dataGridPrimaryKeyColumnColorEnabled: true });
  const connections = useConnectionStore();
  connections.connections = [{ id: "shared", db_type: "mysql", color: "#22c55e", production_databases: ["prod_db"], production_badge_scope: "connection" } as ConnectionConfig];
  const database = ref("test_db");
  const result: QueryResult = { columns: ["id"], rows: [["first"], ["second"]], has_more: false, affected_rows: 0, execution_time_ms: 0 };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context, result, tableMeta: { tableName: "chat_session", columns: [], primaryKeys: ["id"] }, database: database.value, connectionId: "shared", colorizeConnection: settings.editorSettings.dataGridConnectionColors })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    const style = host.querySelector<HTMLElement>("[data-grid-root]")!.style;
    const header = () => style.getPropertyValue("--data-grid-connection-header-bg");
    const hover = () => style.getPropertyValue("--data-grid-connection-header-hover-bg");
    const gutter = () => style.getPropertyValue("--data-grid-row-number-default-bg");
    const headerColumnTint = () => host.querySelector(".data-grid-header-cell [data-column-color-tint]");
    expect(headerColumnTint()).not.toBeNull();
    expect(header()).toBe("");
    expect(hover()).toBe("");
    settings.updateEditorSettings({ dataGridConnectionColors: true });
    await nextTick();
    expect(headerColumnTint()).toBeNull();
    const green = header();
    const greenHover = hover();
    expect(greenHover).toMatch(/^rgb\(/);
    expect(greenHover).not.toBe(green);
    const greenGutter = gutter();
    expect(green).toMatch(/^rgb\(/);
    expect(greenGutter).toMatch(/^rgb\(/);
    expect(green).not.toBe(greenGutter);
    database.value = "PROD_DB";
    await nextTick();
    const red = header();
    expect(red).toMatch(/^rgb\(/);
    expect(red).not.toBe(green);
    expect(hover()).not.toBe(greenHover);
    expect(hover()).not.toBe(red);
    expect(gutter()).not.toBe(greenGutter);
    connections.connections[0]!.color = "";
    await nextTick();
    expect(header()).toBe(red);
    database.value = "test_db";
    await nextTick();
    expect(header()).toBe("");
    expect(hover()).toBe("");
    expect(gutter()).toBe("");
    expect(headerColumnTint()).not.toBeNull();
    connections.connections[0]!.is_production = true;
    await nextTick();
    expect(header()).toBe(red);
    settings.updateEditorSettings({ dataGridConnectionColors: false });
    await nextTick();
    expect(header()).toBe("");
    expect(hover()).toBe("");
    expect(gutter()).toBe("");
  } finally {
    app.unmount();
    host.remove();
  }
});

it.each([true, false])("only replaces the default row number paint in dark=%s", (isDark) => {
  const theme = resolveDataGridPaintTheme({ getVar: () => "", isDark });
  const tinted = resolveDataGridPaintTheme({ getVar: (key) => (key === "--data-grid-row-number-default-bg" ? "rgb(31, 58, 35)" : ""), isDark });
  expect(tinted).toEqual({ ...theme, rowNumberDefault: "rgb(31, 58, 35)" });
});

it.each([true, false])("uses a softer opaque gutter tint and ignores missing or invalid colors in dark=%s", (dark) => {
  for (const color of [undefined, "", "bad-color", "rgba(1, 2, 3, 0)"]) {
    expect(dataGridConnectionColors(color, false, dark)).toBeUndefined();
  }
  const green = dataGridConnectionColors("#22c55e", false, dark)!;
  const red = dataGridConnectionColors("#22c55e", true, dark)!;
  expect(red).toEqual(dataGridConnectionColors(undefined, true, dark));
  const contrast = (color: string) => {
    const [, r, g] = /^rgb\((\d+), (\d+), \d+\)$/.exec(color)!;
    return Number(r) - Number(g);
  };
  expect(contrast(green.headerHover)).toBeLessThan(contrast(green.header));
  expect(contrast(red.headerHover)).toBeGreaterThan(contrast(red.header));
  expect(contrast(green.header)).toBeLessThan(contrast(green.rowNumber));
  expect(contrast(green.rowNumber)).toBeLessThan(0);
  expect(contrast(red.header)).toBeGreaterThan(contrast(red.rowNumber));
  expect(contrast(red.rowNumber)).toBeGreaterThan(0);
});
