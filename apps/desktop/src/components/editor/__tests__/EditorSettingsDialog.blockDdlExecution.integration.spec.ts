// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import { DEFAULT_DESKTOP_SETTINGS, DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings, type EditorSettings } from "@/stores/settingsStore";

const hoisted = vi.hoisted(() => ({
  editorSettings: null as EditorSettings | null,
  updateEditorCalls: [] as Array<Partial<EditorSettings>>,
  closes: [] as boolean[],
}));

vi.mock("vue-i18n", async () => {
  const { ref } = await import("vue");
  const locale = ref("zh-CN");
  const t = (key: string) => key;
  return {
    createI18n: () => ({ global: { t, locale }, install: () => undefined }),
    useI18n: () => ({ t, locale }),
  };
});

vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = defineComponent({
    setup(_props, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return {
    Dialog: defineComponent({
      props: { open: { type: Boolean, default: false } },
      setup:
        (props, { slots }) =>
        () =>
          props.open ? h("div", slots.default?.()) : null,
    }),
    DialogContent: passthrough,
    DialogFooter: passthrough,
    DialogHeader: passthrough,
    DialogTitle: passthrough,
  };
});

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      props: { disabled: { type: Boolean, default: false } },
      setup(props, { attrs, slots }) {
        return () => h("button", { ...attrs, disabled: props.disabled ? true : undefined }, slots.default?.());
      },
    }),
  };
});

vi.mock("@/components/settings/ChangelogPanel.vue", async () => {
  const { defineComponent } = await import("vue");
  return { default: defineComponent({ setup: () => () => null }) };
});

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connections: [],
    sidebarLayout: { groups: [], order: [] },
    activeConnectionId: null,
    getConfig: () => null,
    databaseCompatibilityMode: () => null,
    refreshAllTree: vi.fn(async () => undefined),
    refreshSidebarObjectPagination: vi.fn(async () => undefined),
  }),
}));

vi.mock("@/stores/settingsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/settingsStore")>();
  hoisted.editorSettings = actual.normalizeEditorSettings({ ...actual.DEFAULT_EDITOR_SETTINGS });
  const store = {
    settingsPageActive: false,
    get editorSettings() {
      if (!hoisted.editorSettings) throw new Error("editor settings were not initialized");
      return hoisted.editorSettings;
    },
    desktopSettings: { ...actual.DEFAULT_DESKTOP_SETTINGS },
    mcpGlobalPolicy: { configured: false, readOnly: false },
    aiConfigs: [],
    aiDefaultTemplatesByDbType: {},
    defaultAiMode: "ask",
    restoreLastConversation: false,
    initMcpGlobalPolicy: vi.fn(async () => undefined),
    updateMcpGlobalPolicy: vi.fn(async () => undefined),
    initAiConfigs: vi.fn(async () => undefined),
    initDesktopSettings: vi.fn(async () => undefined),
    updateEditorSettingsAndPersist: vi.fn(async () => undefined),
    updateEditorSettings: vi.fn((partial: Partial<EditorSettings>) => {
      hoisted.updateEditorCalls.push(partial);
      hoisted.editorSettings = actual.normalizeEditorSettings({ ...hoisted.editorSettings, ...partial });
    }),
    persistEditorSettings: vi.fn(async () => undefined),
    updateDesktopSettings: vi.fn(async () => undefined),
    reloadAiConfigs: vi.fn(async () => undefined),
    removeTemplateFromDefaultAndLastUsed: vi.fn(),
    setDefaultTemplatesForDbType: vi.fn(),
    updateAiConfigItem: vi.fn(),
    createAiConfig: vi.fn(),
    deleteAiConfig: vi.fn(),
    setDefaultAiConfig: vi.fn(),
    setDefaultAiMode: vi.fn(),
    setRestoreLastConversation: vi.fn(),
  };
  return { ...actual, useSettingsStore: () => store };
});

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadHistoryRetentionLimit: async () => 5000,
    saveHistoryRetentionLimit: async () => undefined,
    loadMcpHistoryRetentionLimit: async () => 5000,
    saveMcpHistoryRetentionLimit: async () => undefined,
    cleanupMcpHistoryRetention: async () => 0,
  };
});

import EditorSettingsDialog from "../EditorSettingsDialog.vue";
import { TooltipProvider } from "@/components/ui/tooltip";

if (!("ResizeObserver" in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
});

async function flushAsyncUpdates() {
  for (let i = 0; i < 5; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

async function mountEditorTab() {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(TooltipProvider, null, {
          default: () =>
            h(EditorSettingsDialog, {
              variant: "page",
              initialTab: "editor",
              "onUpdate:open": (open: boolean) => hoisted.closes.push(open),
            }),
        }),
    }),
  );
  app.use(createPinia());
  app.mount(host);
  mountedApps.push({ app, host });
  await flushAsyncUpdates();
  return host;
}

function button(host: HTMLElement, text: string) {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text)!;
}

beforeEach(() => {
  hoisted.editorSettings = normalizeEditorSettings({ ...DEFAULT_EDITOR_SETTINGS });
  hoisted.updateEditorCalls = [];
  hoisted.closes = [];
  expect(DEFAULT_DESKTOP_SETTINGS).toBeDefined();
});

describe("EditorSettingsDialog blockDdlExecution setting", { timeout: 30_000 }, () => {
  it("renders the DDL guardrail inside the dangerous-operation protection group with scope hint and persists toggled state on Apply", async () => {
    const host = await mountEditorTab();
    const guardGroup = host.querySelector<HTMLElement>("[data-editor-dangerous-operations-guard]");
    expect(guardGroup, "Dangerous operation protection group must wrap both guard toggles").not.toBeNull();
    expect(guardGroup!.querySelector("#editor-confirm-dangerous-sql")).not.toBeNull();
    expect(guardGroup!.querySelector("[data-editor-block-ddl-scope-hint]")?.textContent?.trim()).toBe("settings.blockDdlExecutionScopeHint");

    const toggle = guardGroup!.querySelector<HTMLButtonElement>("#editor-block-ddl-execution");
    expect(toggle, "Restrict DDL execution switch must be inside the dangerous-operation group").not.toBeNull();
    expect(toggle!.getAttribute("aria-checked")).toBe("false");

    toggle!.click();
    await flushAsyncUpdates();
    expect(toggle!.getAttribute("aria-checked")).toBe("true");

    const apply = button(host, "settings.apply");
    expect(apply.disabled, "toggling blockDdlExecution must stage a dirty draft").toBe(false);
    apply.click();
    await flushAsyncUpdates();

    expect(hoisted.updateEditorCalls.at(-1)).toMatchObject({ blockDdlExecution: true });
    expect(hoisted.editorSettings?.blockDdlExecution).toBe(true);
    expect(apply.disabled, "Apply must return to clean state after saving").toBe(true);
  });

  it("resets blockDdlExecution back to false when resetting the Editor section", async () => {
    hoisted.editorSettings = normalizeEditorSettings({ ...DEFAULT_EDITOR_SETTINGS, blockDdlExecution: true });
    const host = await mountEditorTab();
    const toggle = host.querySelector<HTMLButtonElement>("#editor-block-ddl-execution")!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    const resetSection = button(host, "settings.resetDefaults");
    resetSection.click();
    await flushAsyncUpdates();

    expect(toggle.getAttribute("aria-checked")).toBe("false");
    button(host, "settings.apply").click();
    await flushAsyncUpdates();

    expect(hoisted.updateEditorCalls.at(-1)).toMatchObject({ blockDdlExecution: false });
    expect(hoisted.editorSettings?.blockDdlExecution).toBe(false);
  });
});
