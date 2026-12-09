// @vitest-environment happy-dom
import { createApp, nextTick, type Component } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";

const windowState = vi.hoisted(() => ({ label: "main", alwaysOnTop: false, windows: false }));
const listeners = vi.hoisted(() => [] as Array<{ event: string; unlisten: () => void }>);
const startDragging = vi.hoisted(() => vi.fn(async () => {}));
const toggleMaximize = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/platform")>()),
  isWindows: () => windowState.windows,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string) => {
    const entry = { event, unlisten: () => {} };
    entry.unlisten = () => {
      const index = listeners.indexOf(entry);
      if (index >= 0) listeners.splice(index, 1);
    };
    listeners.push(entry);
    return entry.unlisten;
  }),
  emit: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getAllWebviewWindows: vi.fn(async () => []),
  WebviewWindow: { getByLabel: vi.fn(async () => null) },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: windowState.label,
    isMaximized: async () => false,
    isFullscreen: async () => false,
    isAlwaysOnTop: async () => windowState.alwaysOnTop,
    setAlwaysOnTop: async (value: boolean) => {
      windowState.alwaysOnTop = value;
    },
    onResized: async () => () => {},
    onFocusChanged: async () => () => {},
    minimize: async () => {},
    startDragging,
    toggleMaximize,
  }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: { name: "ButtonStub", template: `<button><slot /></button>` },
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: { name: "TooltipStub", template: `<span><slot /></span>` },
  TooltipTrigger: { name: "TooltipTriggerStub", template: `<span><slot /></span>` },
  TooltipContent: { name: "TooltipContentStub", template: `<span><slot /></span>` },
}));
vi.mock("@/components/ui/LightDropdown.vue", () => ({
  default: {
    name: "LightDropdownStub",
    props: ["items"],
    emits: ["update:modelValue"],
    template: `<div data-light-dropdown><button v-for="item in items" :key="item.value" :data-toolbar-menu-item="item.value" :disabled="item.disabled" @click="$emit('update:modelValue', item.value)">{{ item.label }}</button></div>`,
  },
}));
vi.mock("@/components/layout/WindowControls.vue", () => ({
  default: { name: "WindowControlsStub", template: `<div />` },
}));
vi.mock("@/components/export/ExportProgressPopover.vue", () => ({
  default: { name: "ExportProgressPopoverStub", template: `<div />` },
}));
vi.mock("@/components/layout/ToolbarUpdateIcon.vue", () => ({
  default: { name: "ToolbarUpdateIconStub", template: `<span />` },
}));

import AppToolbar from "../AppToolbar.vue";
import DetachedTabHeader from "../DetachedTabHeader.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const PIN_ON_LABEL = "pin-window";
const PIN_OFF_LABEL = "unpin-window";
const ALWAYS_ON_TOP_EVENT = "dbx:window-always-on-top-changed";

let pinia: ReturnType<typeof createPinia>;

function mount(component: Component, props: Record<string, unknown>): { host: HTMLDivElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(component, props);
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
      messages: { en: { toolbar: { alwaysOnTop: PIN_ON_LABEL, alwaysOnTopOff: PIN_OFF_LABEL } } },
    }),
  );
  app.mount(host);
  return {
    host,
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

/** The window state sync runs after the component mounts, so wait for it before touching the DOM. */
async function settled(): Promise<void> {
  await vi.waitFor(() => {
    expect(listeners.some((listener) => listener.event === ALWAYS_ON_TOP_EVENT)).toBe(true);
  });
}

function pinButton(host: HTMLElement, label: string = PIN_ON_LABEL): Element | null {
  return host.querySelector(`[aria-label="${label}"]`);
}

function clickPin(host: HTMLElement, label: string = PIN_ON_LABEL): void {
  const button = pinButton(host, label);
  expect(button).not.toBeNull();
  button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

function toolbarPointer(target: Element, type: string, x: number, buttons: number) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, clientX: x, buttons }));
}

const toolbarProps = {
  isDark: false,
  themeMode: "light",
  showAiPanel: false,
  activeAiRunCount: 0,
  awaitingAiRunCount: 0,
  showHistory: false,
  showSqlLibrary: false,
  sqlLibrarySaveFeedbackId: 0,
  showSqlFilePanel: false,
  showDriverStore: false,
  showPluginCenter: false,
  showSettingsPage: false,
  checkingUpdates: false,
  hasUpdateAvailable: false,
  isDownloadingUpdate: false,
  downloadProgress: null,
  updateReadyToInstall: false,
  updateReady: false,
  agentDriverUpdateCount: 0,
  hasMcpUpdateAvailable: false,
  hasConnections: false,
  canNewQuery: false,
  hasSqlFileConnections: false,
  immediateSyncing: false,
};

describe("desktop window toolbar", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    listeners.length = 0;
    windowState.label = "main";
    windowState.alwaysOnTop = false;
    windowState.windows = false;
    startDragging.mockClear();
    toggleMaximize.mockClear();
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it("keeps Tauri's native drag path on platforms other than Windows", async () => {
    const { host, unmount } = mount(AppToolbar, toolbarProps);
    await settled();

    expect(host.querySelector(".app-toolbar")?.getAttribute("data-tauri-drag-region")).toBe("");
    expect(host.querySelector('.app-toolbar > [data-tauri-drag-region=""]')).not.toBeNull();

    unmount();
  });

  it.each([".app-toolbar", "[data-toolbar-workspace-spacer]"])("only starts a Windows window move after a held pointer travels on %s", async (selector) => {
    windowState.windows = true;
    const { host, unmount } = mount(AppToolbar, toolbarProps);
    await settled();

    const region = host.querySelector(selector)!;
    // Tauri's injected handler must leave these regions alone on Windows.
    expect(region.hasAttribute("data-tauri-drag-region")).toBe(false);
    toolbarPointer(region, "pointerdown", 0, 1);
    toolbarPointer(region, "pointermove", 2, 1);
    toolbarPointer(region, "pointerup", 2, 0);
    toolbarPointer(region, "pointermove", 20, 0);
    expect(startDragging).not.toHaveBeenCalled();

    toolbarPointer(region, "pointerdown", 0, 1);
    toolbarPointer(region, "pointermove", 20, 1);
    toolbarPointer(region, "pointermove", 30, 1);
    expect(startDragging).toHaveBeenCalledOnce();

    unmount();
  });

  it("ignores canceled Windows drags and gestures starting on toolbar buttons", async () => {
    windowState.windows = true;
    const { host, unmount } = mount(AppToolbar, toolbarProps);
    await settled();

    const toolbar = host.querySelector(".app-toolbar")!;
    const button = toolbar.querySelector("button")!;
    toolbarPointer(toolbar, "pointerdown", 0, 1);
    toolbarPointer(toolbar, "pointercancel", 0, 0);
    toolbarPointer(toolbar, "pointermove", 20, 1);

    toolbarPointer(button, "pointerdown", 0, 1);
    toolbarPointer(button, "pointermove", 20, 1);
    button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(startDragging).not.toHaveBeenCalled();
    expect(toggleMaximize).not.toHaveBeenCalled();

    toolbar.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await vi.waitFor(() => expect(toggleMaximize).toHaveBeenCalledOnce());
    unmount();
  });

  it("hides the main toolbar pin control until the appearance setting opts in", async () => {
    const settingsStore = useSettingsStore();
    const { host, unmount } = mount(AppToolbar, toolbarProps);
    await settled();

    expect(pinButton(host)).toBeNull();

    settingsStore.editorSettings.toolbarItems.alwaysOnTop = true;
    await nextTick();

    expect(pinButton(host)).not.toBeNull();
    expect(pinButton(host, PIN_OFF_LABEL)).toBeNull();

    unmount();
  });

  it("hides the detached window pin control until the appearance setting opts in", async () => {
    const settingsStore = useSettingsStore();
    const { host, unmount } = mount(DetachedTabHeader, { title: "SQL" });
    await settled();

    expect(pinButton(host)).toBeNull();

    settingsStore.editorSettings.toolbarItems.alwaysOnTop = true;
    await nextTick();

    expect(pinButton(host)).not.toBeNull();

    unmount();
  });

  it("keeps the pin control reachable while the window is pinned so it can be unpinned again", async () => {
    const settingsStore = useSettingsStore();
    const { host, unmount } = mount(AppToolbar, toolbarProps);
    await settled();

    settingsStore.editorSettings.toolbarItems.alwaysOnTop = true;
    await nextTick();
    expect(pinButton(host)).not.toBeNull();

    clickPin(host);
    await vi.waitFor(() => expect(windowState.alwaysOnTop).toBe(true));
    await vi.waitFor(() => expect(pinButton(host, PIN_OFF_LABEL)).not.toBeNull());

    // Turning the setting off while the window is pinned must not strand the
    // user with a pinned window and no control left to undo it.
    settingsStore.editorSettings.toolbarItems.alwaysOnTop = false;
    await nextTick();
    expect(pinButton(host, PIN_OFF_LABEL)).not.toBeNull();

    clickPin(host, PIN_OFF_LABEL);
    await vi.waitFor(() => expect(windowState.alwaysOnTop).toBe(false));
    await vi.waitFor(() => expect(pinButton(host, PIN_OFF_LABEL)).toBeNull());

    unmount();
  });

  it("exposes backup and MCP shortcuts from the more menu", async () => {
    const openBackups = vi.fn();
    const openMcpSettings = vi.fn();
    const { host, unmount } = mount(AppToolbar, {
      ...toolbarProps,
      onOpenBackups: openBackups,
      onOpenMcpSettings: openMcpSettings,
    });
    await settled();
    await nextTick();

    const backupButton = host.querySelector<HTMLButtonElement>('[data-toolbar-menu-item="database-backups"]');
    const mcpButton = host.querySelector<HTMLButtonElement>('[data-toolbar-menu-item="mcp-settings"]');

    expect(backupButton).not.toBeNull();
    expect(mcpButton).not.toBeNull();

    backupButton?.click();
    mcpButton?.click();

    expect(openBackups).toHaveBeenCalledOnce();
    expect(openMcpSettings).toHaveBeenCalledOnce();

    unmount();
  });

  it("disables the immediate sync action while syncing", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.editorSettings.toolbarItems.immediateSync = true;
    const { host, unmount } = mount(AppToolbar, { ...toolbarProps, immediateSyncing: true });
    await settled();

    const button = host.querySelector('[aria-label="toolbar.immediateSync"]');
    expect(button?.getAttribute("aria-busy")).toBe("true");
    expect((button as HTMLButtonElement | null)?.disabled).toBe(true);

    unmount();
  });

  it("renders shortcut hints in toolbar button tooltips", async () => {
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({
      shortcuts: {
        ...settingsStore.editorSettings.shortcuts,
        newQuery: "Mod+N",
        toggleSidebar: "Mod+B",
        openSettings: "Mod+,",
        toggleAiPanel: "Mod+I",
      },
    });

    const { host, unmount } = mount(AppToolbar, {
      ...toolbarProps,
      showSidebarExpand: true,
      canNewQuery: true,
    });
    await settled();
    await nextTick();

    const tooltips = [...host.querySelectorAll(".app-toolbar span")].map((el) => el.textContent?.trim() ?? "");
    expect(tooltips.some((text) => text.includes("toolbar.newQuery (") && text.includes("N)"))).toBe(true);
    expect(tooltips.some((text) => text.includes("sidebar.expand (") && text.includes("B)"))).toBe(true);
    expect(tooltips.some((text) => text.includes("settings.title (") && text.includes(","))).toBe(true);
    expect(tooltips.some((text) => text.includes("AI (") && text.includes("I)"))).toBe(true);

    unmount();
  });
});
