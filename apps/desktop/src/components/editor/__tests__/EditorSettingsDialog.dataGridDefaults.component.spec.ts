// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { useSettingsStore } from "@/stores/settingsStore";
import { tableColumnTemplateFieldNamesForDatabase } from "@/lib/table/tableColumnTemplates";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

// 重置设置草稿无需加载连接和查询会话。
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [] }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tabs: [] }) }));

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  loadAiConfigs: async () => [],
  loadAiConfig: async () => null,
  loadAiChatSelection: async () => null,
  loadDesktopSettings: async () => null,
  saveDesktopSettings: async () => undefined,
  loadEditorSettings: async () => null,
  saveEditorSettings: async (settings: unknown) => settings,
  loadMcpGlobalPolicy: async () => ({}),
}));

it("resets automatic full text loading from both the data tab and the global reset", async () => {
  const tab = ref("data");
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: tab.value }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  const toggle = () => host.querySelector<HTMLElement>("#data-grid-auto-load-table-text")!;
  const button = (key: string) => Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.trim() === key)!;
  try {
    app.mount(host);
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("false"));
    for (const scope of ["data", "about"]) {
      toggle().click();
      await nextTick();
      expect(toggle().getAttribute("aria-checked")).toBe("true");
      tab.value = scope;
      await nextTick();
      button(scope === "data" ? "settings.resetDefaults" : "settings.resetAllDefaults").click();
      tab.value = "data";
      await nextTick();
      expect(toggle().getAttribute("aria-checked")).toBe("false");
    }
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("resets a custom main window title both on appearance and from reset all", async () => {
  vi.stubGlobal("__TAURI__", {});
  const tab = ref("appearance");
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: tab.value }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  const title = () => host.querySelector<HTMLInputElement>("#main-window-title")!;
  const button = (key: string) => Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.trim() === key)!;
  try {
    app.mount(host);
    await vi.waitFor(() => expect(title()?.value).toBe(""));
    for (const scope of ["appearance", "about"]) {
      title().value = "Local profile";
      title().dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      tab.value = scope;
      await nextTick();
      button(scope === "appearance" ? "settings.resetDefaults" : "settings.resetAllDefaults").click();
      tab.value = "appearance";
      await nextTick();
      expect(title().value).toBe("");
    }
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("clears a group-only override without enabling a preset or removing explicit empty types", async () => {
  const pinia = createPinia();
  const settings = useSettingsStore(pinia);
  await settings.initEditorSettings();
  settings.editorSettings.tableColumnTemplateFields = ["pending", "empty | mysql:<empty>", "shared | mysql:int | group.mysql:old | postgres:uuid | group.postgres:pg"];
  vi.stubGlobal("fetch", async () => new Response("null"));
  const version = ref(0);
  const app = createApp({ render: () => h(EditorSettingsDialog, { key: version.value, variant: "page", initialTab: "data" }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  const group = (name: string) => host.querySelector<HTMLInputElement>(`[aria-label="connectionGroup.group ${name}"]`)!;
  const enter = async (name: string, value: string) => {
    const input = group(name);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  try {
    app.mount(host);
    await vi.waitFor(() => expect(group("shared")?.value).toBe("old"));
    for (const name of ["pending", "empty"]) {
      await enter(name, "temp");
      await enter(name, "   ");
    }
    await enter("shared", "");
    Array.from(host.querySelectorAll("button"))
      .find((el) => el.textContent?.trim() === "settings.apply")!
      .click();
    await vi.waitFor(() => expect(settings.editorSettings.tableColumnTemplateFields.join("|")).not.toContain("group.mysql:old"));
    version.value++;
    await nextTick();
    await vi.waitFor(() => expect(group("shared")?.value).toBe(""));
    const fields = settings.editorSettings.tableColumnTemplateFields;
    expect(tableColumnTemplateFieldNamesForDatabase(fields, "mysql")).toEqual(["empty", "shared"]);
    expect(tableColumnTemplateFieldNamesForDatabase(fields, "postgres")).toEqual(["shared"]);
    expect(fields).toEqual(["pending", "empty | mysql:<empty>", "shared | mysql:int | postgres:uuid | group.postgres:pg"]);
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
