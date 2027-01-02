// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import AppToolbar from "../AppToolbar.vue";
import { useSettingsStore } from "@/stores/settingsStore";

vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key, locale: { value: "en" } }) }));
vi.mock("@/composables/useWindowControls", () => ({
  MAC_TRAFFIC_LIGHT_X: 0,
  macTrafficLightInsetPaddingForScale: () => 0,
  shouldReserveMacTrafficLightInset: () => false,
  useWindowControls: () => ({ isMac: false, isDesktop: true, showControls: false, isFullscreen: { value: false }, isAlwaysOnTop: { value: false } }),
}));
vi.mock("@/components/plugins/PluginShortcutToolbar.vue", () => ({ default: { render: () => null } }));

const key = "dbx-toolbar-group-actions";
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

function mountToolbar() {
  const host = document.body.appendChild(document.createElement("div"));
  const onOpenTransfer = vi.fn(),
    onOpenGithub = vi.fn(),
    onOpenDriverStore = vi.fn(),
    onOpenPluginCenter = vi.fn(),
    onToggleHistory = vi.fn();
  const app = createApp(() =>
    h(TooltipProvider, null, {
      default: () =>
        h(AppToolbar, {
          themeMode: "light",
          isDark: false,
          workspaceWindowLabel: "detached",
          workspaceWindowTargets: [{ label: "main", title: "Main" }],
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
          hasConnections: true,
          canNewQuery: true,
          hasSqlFileConnections: true,
          immediateSyncing: false,
          onOpenTransfer,
          onOpenGithub,
          onOpenDriverStore,
          onOpenPluginCenter,
          onToggleHistory,
        }),
    }),
  );
  const pinia = createPinia();
  app.use(pinia);
  const settings = useSettingsStore(pinia).editorSettings;
  Object.assign(settings.toolbarItems, { github: true, theme: true, dataTransfer: true, driverManager: true, pluginCenter: true, history: true });
  app.mount(host);
  async function select(menu: string, label: string) {
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="' + menu + '"]');
    expect(button).toBeTruthy();
    button!.click();
    await nextTick();
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === label);
    expect(item, label).toBeTruthy();
    item!.click();
    await nextTick();
  }
  function before(a: string, b: string) {
    const nodes = Array.from(host.querySelectorAll(a + ", " + b));
    expect(nodes).toHaveLength(2);
    expect(nodes[0].matches(a)).toBe(true);
  }
  return {
    host,
    onOpenTransfer,
    onOpenGithub,
    onOpenDriverStore,
    onToggleHistory,
    select,
    before,
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

it("groups real toolbar actions, keeps workspace focus in visual order and restores the persisted layout", async () => {
  const t = mountToolbar();
  try {
    expect(t.host.querySelector(".app-toolbar-group")).toBeNull();
    t.before("[data-workspace-window-menu] button", ".toolbar-label-toggle");
    await t.select("common.more", "Group toolbar actions");
    expect(localStorage.getItem(key)).toBe("true");
    t.before(".toolbar-label-toggle", "[data-workspace-window-menu] button");
    t.before("[data-workspace-window-menu] button", '[data-toolbar-item="settings"]');
    expect(t.host.querySelector('[data-toolbar-item="dataTransfer"]')).toBeNull();
    await t.select("Data", "transfer.dataTransfer");
    expect(t.onOpenTransfer).toHaveBeenCalledOnce();
    await t.select("Tools", "toolbar.driverManager");
    expect(t.onOpenDriverStore).toHaveBeenCalledOnce();
    await t.select("Tools", "GitHub");
    expect(t.onOpenGithub).toHaveBeenCalledOnce();
  } finally {
    t.unmount();
  }
  const restored = mountToolbar();
  try {
    restored.before(".toolbar-label-toggle", "[data-workspace-window-menu] button");
    await restored.select("common.more", "Restore toolbar layout");
    expect(localStorage.getItem(key)).toBe("false");
    restored.before("[data-workspace-window-menu] button", ".toolbar-label-toggle");
    expect(restored.host.querySelector('[data-toolbar-item="dataTransfer"]')).toBeTruthy();
  } finally {
    restored.unmount();
  }
});

it("retains primary, grouped and overflowed right actions in the collapsed More menu", async () => {
  localStorage.setItem(key, "true");
  const t = mountToolbar();
  try {
    const bar = t.host.querySelector<HTMLElement>(".app-toolbar")!;
    Object.defineProperty(bar, "clientWidth", { value: 100, configurable: true });
    const clone = bar.cloneNode.bind(bar);
    vi.spyOn(bar, "cloneNode").mockImplementation((deep) => {
      const copy = clone(deep);
      Object.defineProperty(copy, "scrollWidth", { value: 900 });
      return copy;
    });
    window.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(t.host.querySelector(".app-toolbar-group")).toBeNull());
    await t.select("common.more", "history.title");
    await t.select("common.more", "transfer.dataTransfer");
    await t.select("common.more", "GitHub");
    expect(t.onToggleHistory).toHaveBeenCalledOnce();
    expect(t.onOpenTransfer).toHaveBeenCalledOnce();
    expect(t.onOpenGithub).toHaveBeenCalledOnce();
  } finally {
    t.unmount();
  }
});
