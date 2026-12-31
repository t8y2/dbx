// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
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

vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<typeof import("vue-i18n")>("vue-i18n");
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) };
});

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { clearSqlParameterHistory, loadSqlParameterHistory } from "@/lib/sql/sqlParameterHistory";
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

  it("opens the parameter manager to save a preview without executing SQL", async () => {
    clearSqlParameterHistory();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [{ id: "conn-1", name: "conn", db_type: "mysql", color: "" } as never];
    const onToolbarExecute = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    app = createApp(EditorToolbar, {
      activeTab: { id: "tab-1", title: "SQL", connectionId: "conn-1", database: "db", sql: "@set tenant = 42;\nSELECT @tenant, :size;", mode: "query", isExecuting: false, isCancelling: false, isExplaining: false },
      activeConnection: connectionStore.getConfig("conn-1"),
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      explainMode: "explain",
      blockDangerousRedisCommands: false,
      sqlKeywordCase: "preserve",
      databaseRequiredSignal: 0,
      autoCommit: true,
      onToolbarExecute,
    });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} } }));
    app.mount(host);
    await nextTick();
    const control = host.querySelector<HTMLButtonElement>('button[aria-label="sqlParameters.title"]')!;
    expect(control).toBeTruthy();
    control.click();
    await vi.waitFor(() => expect(document.querySelector("input[data-form-type=other]")).toBeTruthy(), { timeout: 15000 });
    const input = document.querySelector<HTMLInputElement>("input[data-form-type=other]")!;
    expect(document.querySelector('[data-testid="sql-parameters-ignore"]')).toBeNull();
    input.value = "round_trip";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const form = input.closest("form")!;
    expect(form.querySelectorAll("input[data-form-type=other]")).toHaveLength(1);
    expect(form.querySelector("pre")?.textContent).toContain("SELECT 42,");
    expect(form.querySelector("pre")?.textContent).toContain("round_trip");
    expect(form.querySelector("button[type=submit]")?.textContent).toBe("common.save");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(onToolbarExecute).not.toHaveBeenCalled();
    expect(loadSqlParameterHistory("size")[0]).toEqual({ kind: "string", value: "round_trip" });
    clearSqlParameterHistory();
  }, 20000);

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
