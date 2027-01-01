// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ContentArea from "../ContentArea.vue";

it.each([
  { enabled: true, opened: true, count: 1 },
  { enabled: false, opened: true, count: 0 },
  { enabled: true, opened: false, count: 0 },
])("defers a restored data reload until the connection opens ($enabled / $opened)", async ({ enabled, opened, count }) => {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  useSettingsStore(pinia).editorSettings.autoReloadRestoredDataTabsOnOpen = enabled;
  store.waitingForStartupOpen.add("sales");
  const query = useQueryStore(pinia);
  const id = query.createTab("sales", "shop", "orders", "data", "public");
  const tab = query.tabs.find((item) => item.id === id)!;
  tab.whereInput = "id > 7";
  tab.orderByInput = "id DESC";
  const reload = vi.fn();
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(ContentArea, { activeTab: tab, hasExecutableSql: false, activeOutputView: "result", formatSqlRequest: null, compressSqlRequest: null, keywordCaseRequest: null, blockDangerousRedisCommands: true, onReload: reload })) });
  app.use(pinia).use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  expect(reload).not.toHaveBeenCalled();
  if (opened) store.connectedIds.add("sales");
  store.waitingForStartupOpen.delete("sales");
  await nextTick();
  expect(reload).toHaveBeenCalledTimes(count);
  if (count) expect(reload).toHaveBeenCalledWith(id, undefined, undefined, "id > 7", "id DESC");
});

it.each([
  { cached: false, opened: true, count: 1 },
  { cached: true, opened: true, count: 0 },
  { cached: false, opened: false, count: 0 },
])("restores DDL locally and waits for an actual connection before loading a missing source ($cached / $opened)", async ({ cached, opened, count }) => {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "sales", name: "Sales", db_type: "postgres", database: "shop", host: "localhost", port: 5432, username: "", password: "" }];
  store.waitingForStartupOpen.add("sales");
  const query = useQueryStore(pinia);
  const id = query.createTab("sales", "shop", "DDL", "query", "public");
  const tab = query.tabs.find((item) => item.id === id)!;
  tab.ddlViewer = { schema: "public", tableName: "orders", ...(cached ? { displaySource: "CREATE TABLE orders (id int);" } : {}) };
  const load = vi.spyOn(query, "loadDdlViewerTab").mockResolvedValue(undefined);
  const app = createApp({
    render: () =>
      h(TooltipProvider, {}, () => h(ContentArea, { activeTab: tab, activeConnection: store.connections[0], hasExecutableSql: false, activeOutputView: "result", formatSqlRequest: null, compressSqlRequest: null, keywordCaseRequest: null, blockDangerousRedisCommands: true, resultOnly: true })),
  });
  app.use(pinia).use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  expect(load).not.toHaveBeenCalled();
  expect(tab.ddlLoad).toBeUndefined();
  if (cached) expect(tab.sql).toContain("orders");
  if (opened) store.connectedIds.add("sales");
  store.waitingForStartupOpen.delete("sales");
  await nextTick();
  expect(load).toHaveBeenCalledTimes(count);
  if (count) expect(load).toHaveBeenCalledWith(id, false);
});
