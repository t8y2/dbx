// @vitest-environment happy-dom
import { createApp, nextTick, reactive, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/button", () => ({
  Button: {
    name: "ButtonStub",
    template: "<button><slot /></button>",
  },
}));

vi.mock("@/components/ui/searchable-select", () => ({
  SearchableSelect: {
    name: "SearchableSelectStub",
    props: ["options"],
    template: '<div><slot v-for="option in options" name="option-action" :option="option" :label="option" /></div>',
  },
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: { name: "TooltipStub", template: "<span><slot /></span>" },
  TooltipTrigger: { name: "TooltipTriggerStub", template: "<span><slot /></span>" },
  TooltipContent: { name: "TooltipContentStub", template: "<span><slot /></span>" },
}));

vi.mock("@/components/ui/LightTooltip.vue", () => ({
  default: {
    name: "LightTooltipStub",
    props: ["delay"],
    template: '<span :data-light-tooltip-delay="delay"><slot /><slot name="content" /></span>',
  },
}));
vi.mock("@/components/ui/TruncatedTextTooltip.vue", () => ({ default: { name: "TruncatedTextTooltipStub", template: "<span />" } }));
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: { name: "DatabaseIconStub", template: "<span />" } }));
vi.mock("@/components/icons/ConnectionPickerIcon.vue", () => ({ default: { name: "ConnectionPickerIconStub", template: "<span />" } }));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({ default: { name: "ConnectionTreeSelectStub", template: '<div><slot name="trigger-label" :label="\'\'" /></div>' } }));
vi.mock("@/components/connection/ConnectionDetailContent.vue", () => ({ default: { name: "ConnectionDetailContentStub", template: "<span />" } }));
vi.mock("@/components/connection/ConnectionGroupPath.vue", () => ({ default: { name: "ConnectionGroupPathStub", template: "<span />" } }));
vi.mock("@/components/common/ProductionContextBadge.vue", () => ({ default: { name: "ProductionContextBadgeStub", template: "<span />" } }));
vi.mock("@/components/objects/ObjectSourceSaveMenu.vue", () => ({ default: { name: "ObjectSourceSaveMenuStub", template: "<span />" } }));

const locale = ref("en");

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return { ...actual, useI18n: () => ({ locale, t: (key: string) => key }) };
});

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { useUiFontFamilyPreview } from "@/composables/useUiFontFamilyPreview";
import EditorToolbar from "../EditorToolbar.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";

describe("EditorToolbar execute-all selection snapshot", () => {
  let app: ReturnType<typeof createApp> | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    document.body.innerHTML = "";
    setActivePinia(createPinia());
  });

  afterEach(() => {
    app?.unmount();
    host?.remove();
    app = undefined;
    host = undefined;
  });

  it("captures the selection before execute-all click and uses that snapshot", async () => {
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "conn-1", name: "conn", db_type: "postgres", color: "" } as never];

    const fullSql = "SELECT first_value;\nSELECT selected_value;";
    const selectedSql = "SELECT selected_value;";
    const snapshot = {
      fullSql,
      selectedSql,
      cursorPos: fullSql.length,
      selectionFrom: fullSql.indexOf(selectedSql),
      selectionTo: fullSql.length,
    };
    let pendingSnapshot: typeof snapshot | undefined;
    let executedSql = "";
    const onExecutePointerDown = vi.fn(() => {
      pendingSnapshot = snapshot;
    });
    const onToolbarExecuteAll = vi.fn((source: "pointer" | "keyboard") => {
      executedSql = source === "pointer" && pendingSnapshot ? pendingSnapshot.selectedSql : fullSql;
    });

    host = document.createElement("div");
    document.body.append(host);
    app = createApp(EditorToolbar, {
      activeTab: { id: "tab-1", title: "SQL", connectionId: "conn-1", database: "db", sql: fullSql, mode: "query", isExecuting: false, isCancelling: false, isExplaining: false },
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      onExecutePointerDown,
      onToolbarExecuteAll,
    });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} } }));
    app.mount(host);
    await nextTick();

    const executeAllButton = host.querySelector<HTMLButtonElement>('button[aria-label="toolbar.executeAllSql"]');
    expect(executeAllButton).not.toBeNull();
    executeAllButton!.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    executeAllButton!.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    await nextTick();

    expect(onExecutePointerDown).toHaveBeenCalledTimes(1);
    expect(onToolbarExecuteAll).toHaveBeenCalledWith("pointer");
    expect(onExecutePointerDown.mock.invocationCallOrder[0]).toBeLessThan(onToolbarExecuteAll.mock.invocationCallOrder[0]!);
    expect(executedSql).toBe(selectedSql);
  });

  function mountQueryToolbar() {
    const settings = useSettingsStore();
    const onToolbarExecute = vi.fn();
    const onCancel = vi.fn();
    const onExplain = vi.fn();
    const onFormatSql = vi.fn();
    const activeTab = reactive({ id: "tab-1", title: "SQL", connectionId: "conn-1", database: "db", sql: "SELECT 1", mode: "query" as const, isExecuting: false, isCancelling: false, isExplaining: false });
    host = document.createElement("div");
    document.body.append(host);
    app = createApp(EditorToolbar, {
      activeTab,
      activeConnection: { id: "conn-1", db_type: "postgres", name: "PG" },
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      onToolbarExecute,
      onCancel,
      onExplain,
      onFormatSql,
    });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} } }));
    app.mount(host);
    const action = (key: string) => Array.from(host!.querySelectorAll("button")).find((button) => button.textContent?.trim() === key);
    return { settings, action, activeTab, onToolbarExecute, onCancel, onExplain, onFormatSql };
  }

  it("remeasures a fixed-width toolbar when labels or the UI font change", async () => {
    vi.useFakeTimers();
    const { previewUiFontFamily, clearUiFontFamilyPreview } = useUiFontFamilyPreview();
    try {
      const { settings, action } = mountQueryToolbar();
      const row = host!.querySelector<HTMLElement>(".app-editor-toolbar")!;
      const labeled = () => !!action("settings.shortcutExecuteSql");
      let labelWidth = 900;
      Object.defineProperties(row, {
        clientWidth: { get: () => 840 },
        scrollWidth: { get: () => (labeled() ? labelWidth : 820) },
      });
      const settle = async () => {
        await nextTick();
        await vi.advanceTimersByTimeAsync(80);
        await nextTick();
      };
      settings.updateEditorSettings({ compactQueryToolbar: true });
      await settle();
      expect(labeled()).toBe(false);
      expect(row.querySelector('button[aria-label="toolbar.moreActions"]')).not.toBeNull();
      labelWidth = 800;
      locale.value = "zh-CN";
      await settle();
      expect(labeled()).toBe(true);
      labelWidth = 905;
      previewUiFontFamily("wide");
      await settle();
      expect(labeled()).toBe(false);
      labelWidth = 800;
      clearUiFontFamilyPreview();
      await settle();
      expect(labeled()).toBe(true);
      settings.updateEditorSettings({ compactQueryToolbar: false });
      await settle();
      expect(labeled()).toBe(false);
      expect(row.querySelector('button[aria-label="toolbar.moreActions"]')).toBeNull();
    } finally {
      locale.value = "en";
      clearUiFontFamilyPreview();
      vi.useRealTimers();
    }
  });

  it("moves helpers to More without changing the labeled execute, stop, explain or format actions", async () => {
    const { settings, action, activeTab, onToolbarExecute, onCancel, onExplain, onFormatSql } = mountQueryToolbar();
    expect(action("settings.shortcutExecuteSql")).toBeUndefined();
    settings.updateEditorSettings({ compactQueryToolbar: true });
    await nextTick();
    expect(host.querySelector('button[aria-label="toolbar.moreActions"]')).not.toBeNull();
    action("settings.shortcutExecuteSql")!.click();
    action("toolbar.explainPlan")!.click();
    action("toolbar.formatSql")!.click();
    expect(onToolbarExecute).toHaveBeenCalledTimes(1);
    expect(onExplain).toHaveBeenCalledTimes(1);
    expect(onFormatSql).toHaveBeenCalledTimes(1);
    activeTab.isExecuting = true;
    await nextTick();
    expect(action("toolbar.formatSql")!.disabled).toBe(true);
    action("toolbar.stopQuery")!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onToolbarExecute).toHaveBeenCalledTimes(1);
    settings.updateEditorSettings({ compactQueryToolbar: false });
    await nextTick();
    expect(action("toolbar.stopQuery")).toBeUndefined();
  });

  it("resolves connection tooltip delay monotonically from hoverTooltipDelayMs", async () => {
    const connectionStore = useConnectionStore();
    const settingsStore = useSettingsStore();
    connectionStore.connections = [{ id: "conn-1", name: "conn", db_type: "postgres", color: "" } as never];

    host = document.createElement("div");
    document.body.append(host);
    app = createApp(EditorToolbar, {
      activeTab: { id: "tab-1", title: "SQL", connectionId: "conn-1", database: "db", sql: "SELECT 1;", mode: "query", isExecuting: false, isCancelling: false, isExplaining: false },
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
    });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} } }));
    app.mount(host);
    await nextTick();

    const tooltipDelay = () => Number(host?.querySelector("[data-light-tooltip-delay]")?.getAttribute("data-light-tooltip-delay"));

    expect(tooltipDelay()).toBe(250);

    settingsStore.updateEditorSettings({ hoverTooltipDelayMs: 100 });
    await nextTick();
    expect(tooltipDelay()).toBe(250);

    settingsStore.updateEditorSettings({ hoverTooltipDelayMs: 1200 });
    await nextTick();
    expect(tooltipDelay()).toBe(1200);

    settingsStore.updateEditorSettings({ hoverTooltipDelayMs: 0 });
    await nextTick();
    expect(tooltipDelay()).toBe(250);
  });
});
