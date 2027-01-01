// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ContentArea from "./ContentArea.vue";

vi.mock("@/components/editor/QueryEditor.vue", () => ({ __esModule: true, default: { render: () => null } }));

// Both French values begin with "Ouvrir dans un", which used to be all that fit.
const contextMenu = {
  ddlOpenMode: "Mode d'ouverture du DDL",
  ddlOpenModeDialog: "Ouvrir dans une boîte de dialogue",
  ddlOpenModeTab: "Ouvrir dans un nouvel onglet",
};

async function mountEditor(ddl: boolean) {
  const pinia = createPinia();
  const settings = useSettingsStore(pinia);
  settings.editorSettings.ddlOpenMode = "tab";
  const update = vi.spyOn(settings, "updateEditorSettings");
  const queries = useQueryStore(pinia);
  const sql = "CREATE TABLE example (id INT)";
  const id = queries.createTab("conn", "test", "example", "query", undefined, sql, undefined, { sourceView: true });
  const activeTab = queries.tabs.find((tab) => tab.id === id)!;
  if (ddl) activeTab.ddlViewer = { tableName: "example", displayMode: "original", originalSource: sql, displaySource: sql };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(ContentArea, {
    activeTab,
    editorOnly: true,
    hasExecutableSql: false,
    activeOutputView: "result",
    formatSqlRequest: null,
    compressSqlRequest: null,
    keywordCaseRequest: null,
    blockDangerousRedisCommands: false,
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "fr", missingWarn: false, fallbackWarn: false, messages: { fr: { contextMenu } } }));
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  await nextTick();
  const trigger = host.querySelector<HTMLElement>(`[role="combobox"][aria-label^="${contextMenu.ddlOpenMode}"]`);
  return { trigger, settings, update, queries, activeTab, sql };
}

async function chooseMode(trigger: HTMLElement, label: string) {
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.trim() === label);
  expect(option).toBeTruthy();
  option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeNull());
}

it("lets a DDL tab change the next open mode without replacing the current viewer", async () => {
  const { trigger, settings, update, queries, activeTab, sql } = await mountEditor(true);
  expect(trigger).toBeTruthy();
  expect(trigger!.title).toContain(contextMenu.ddlOpenModeTab);
  expect(update).not.toHaveBeenCalled();
  const viewer = { ...activeTab.ddlViewer };
  for (const [mode, label] of [
    ["dialog", contextMenu.ddlOpenModeDialog],
    ["tab", contextMenu.ddlOpenModeTab],
  ] as const) {
    await chooseMode(trigger!, label);
    expect(trigger!.getAttribute("aria-label")).toContain(label);
    expect(trigger!.title).toContain(label);
    expect(update).toHaveBeenLastCalledWith({ ddlOpenMode: mode });
    expect(settings.editorSettings.ddlOpenMode).toBe(mode);
    expect(activeTab.ddlViewer).toEqual(viewer);
    expect(activeTab.sql).toBe(sql);
    expect(queries.tabs).toHaveLength(1);
  }
  expect(update).toHaveBeenCalledTimes(2);
});

it("can return to dialogs after a failed DDL load without retrying the query", async () => {
  const { trigger, update, activeTab, queries } = await mountEditor(true);
  const retry = vi.spyOn(queries, "loadDdlViewerTab");
  const failure = { startedAt: Date.now(), error: "Unavailable" };
  activeTab.ddlLoad = failure;
  await nextTick();
  expect(trigger?.isConnected).toBe(true);
  await chooseMode(trigger!, contextMenu.ddlOpenModeDialog);
  expect(update).toHaveBeenCalledExactlyOnceWith({ ddlOpenMode: "dialog" });
  expect(activeTab.ddlLoad).toEqual(failure);
  expect(retry).not.toHaveBeenCalled();
});

it("leaves non-DDL source tabs alone", async () => {
  const { trigger, update } = await mountEditor(false);
  expect(trigger).toBeNull();
  expect(update).not.toHaveBeenCalled();
});
