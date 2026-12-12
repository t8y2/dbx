// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getAllWebviewWindows: vi.fn(async () => []),
  WebviewWindow: { getByLabel: vi.fn(async () => null) },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    isMaximized: async () => false,
    isFullscreen: async () => false,
    isAlwaysOnTop: async () => false,
    setAlwaysOnTop: async () => {},
    onResized: async () => () => {},
    onFocusChanged: async () => () => {},
    minimize: async () => {},
    toggleMaximize: async () => {},
  }),
}));

vi.mock("@/components/sidebar/ConnectionTree.vue", () => ({
  default: { name: "ConnectionTreeStub", template: `<div />` },
}));
vi.mock("@/components/plugins/PluginShortcutBar.vue", () => ({
  default: { name: "PluginShortcutBarStub", template: `<div />` },
}));
vi.mock("@/components/ui/LightDropdown.vue", () => ({
  default: { name: "LightDropdownStub", template: `<div />` },
}));
vi.mock("@/components/ui/LightTooltip.vue", () => ({
  default: { name: "LightTooltipStub", props: ["text"], template: `<span :title="text"><slot /></span>` },
}));
vi.mock("@/components/ui/button", () => ({
  Button: { name: "ButtonStub", template: `<button><slot /></button>` },
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: { name: "DialogStub", template: `<div><slot /></div>` },
  DialogContent: { name: "DialogContentStub", template: `<div><slot /></div>` },
  DialogFooter: { name: "DialogFooterStub", template: `<div><slot /></div>` },
  DialogHeader: { name: "DialogHeaderStub", template: `<div><slot /></div>` },
  DialogTitle: { name: "DialogTitleStub", template: `<div><slot /></div>` },
}));
vi.mock("@/components/ui/input", () => ({
  Input: { name: "InputStub", template: `<input />` },
}));

import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import AppSidebar from "../AppSidebar.vue";

const connection = (id: string, host: string, port: number) =>
  ({
    id,
    name: `Connection ${id}`,
    db_type: "mysql",
    host,
    port,
    username: "root",
    password: "",
    database: "app",
  }) as never;

let pinia: ReturnType<typeof createPinia>;
let host: HTMLDivElement | null = null;

function mountSidebar(props: Record<string, unknown> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(AppSidebar, { sidebarWidth: 260, ...props });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
      messages: { en: {} },
    }),
  );
  app.mount(host);
  return app;
}

beforeEach(() => {
  pinia = createPinia();
});

afterEach(() => {
  host?.remove();
  host = null;
});

describe("AppSidebar shell layout", () => {
  it("does not render a sidebar-only connection endpoint strip (moved to full-width AppStatusBar)", async () => {
    const connectionStore = useConnectionStore(pinia);
    const queryStore = useQueryStore(pinia);
    connectionStore.connections = [connection("c1", "10.0.0.5", 3306)];
    connectionStore.activeConnectionId = "c1";
    queryStore.tabs = [{ id: "t1", connectionId: "c1" } as never];
    queryStore.activeTabId = "t1";

    mountSidebar();
    await nextTick();

    expect(document.querySelector("[data-sidebar-connection-endpoint]")).toBeNull();
  });

  it.each([false, true])("aligns the sidebar top toolbar to exact 40px (h-[40px]) with a bottom hairline when classicLayout=%s", async (classicLayout) => {
    mountSidebar({ classicLayout });
    await nextTick();

    const toolbar = document.querySelector(".app-sidebar-toolbar");
    expect(toolbar).not.toBeNull();
    expect(toolbar?.classList.contains("h-[40px]")).toBe(true);
    expect(toolbar?.classList.contains("border-b")).toBe(true);
    expect(toolbar?.classList.contains("shrink-0")).toBe(true);
  });
});
