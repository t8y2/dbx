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

vi.mock("@/components/ui/LightTooltip.vue", () => ({
  default: { name: "LightTooltipStub", props: ["text"], template: `<span :title="text"><slot /></span>` },
}));
vi.mock("@/components/ui/button", () => ({
  Button: { name: "ButtonStub", template: `<button><slot /></button>` },
}));

import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import AppStatusBar from "../AppStatusBar.vue";

const connection = (id: string, host: string, port: number, dbType = "mysql", database = "app") =>
  ({
    id,
    name: `Connection ${id}`,
    db_type: dbType,
    host,
    port,
    username: "root",
    password: "",
    database,
  }) as never;

let pinia: ReturnType<typeof createPinia>;
let host: HTMLDivElement | null = null;

function mountStatusBar(props: Record<string, unknown> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(AppStatusBar, props);
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      missingWarn: false,
      fallbackWarn: false,
      messages: {
        en: {
          sidebar: {
            collapse: "Collapse sidebar",
            expand: "Expand sidebar",
            noConnections: "No connections yet",
          },
        },
      },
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

describe("AppStatusBar", () => {
  it("renders a full-width 32px bottom status bar with active tab connection endpoint and database", async () => {
    const connectionStore = useConnectionStore(pinia);
    const queryStore = useQueryStore(pinia);
    connectionStore.connections = [connection("c1", "10.0.0.5", 3306, "mysql", "prod"), connection("c2", "10.0.0.6", 5432, "postgresql", "analytics")];
    connectionStore.activeConnectionId = "c2";
    connectionStore.connectedIds.add("c1");
    queryStore.tabs = [{ id: "t1", connectionId: "c1", database: "orders", schema: "public" } as never];
    queryStore.activeTabId = "t1";

    mountStatusBar({ sidebarOpen: true, appVersion: "1.2.3" });
    await nextTick();

    const bar = document.querySelector("[data-app-status-bar]");
    expect(bar).not.toBeNull();
    expect(bar?.classList.contains("app-status-bar")).toBe(true);
    expect(bar?.classList.contains("w-full")).toBe(true);
    expect(bar?.classList.contains("h-8")).toBe(true);

    const dot = document.querySelector("[data-status-bar-connection-dot]");
    expect(dot?.getAttribute("data-status")).toBe("connected");
    expect(document.querySelector("[data-status-bar-connection-name]")?.textContent?.trim()).toBe("Connection c1");
    expect(document.querySelector("[data-status-bar-connection-endpoint]")?.textContent?.trim()).toBe("10.0.0.5:3306");
    expect(document.querySelector("[data-status-bar-database]")?.textContent?.trim()).toBe("orders.public");
    expect(document.querySelector("[data-status-bar-db-type]")?.textContent?.trim()).toBe("MYSQL");
    expect(document.querySelector("[data-status-bar-version]")?.textContent?.trim()).toBe("v1.2.3");
  });

  it("falls back to the selected connection when no tab is open", async () => {
    const connectionStore = useConnectionStore(pinia);
    const queryStore = useQueryStore(pinia);
    connectionStore.connections = [connection("c1", "db.internal", 15432, "postgresql", "main")];
    connectionStore.activeConnectionId = "c1";
    connectionStore.connectingIds.add("c1");
    queryStore.tabs = [];
    queryStore.activeTabId = null;

    mountStatusBar();
    await nextTick();

    expect(document.querySelector("[data-status-bar-connection-dot]")?.getAttribute("data-status")).toBe("connecting");
    expect(document.querySelector("[data-status-bar-connection-endpoint]")?.textContent?.trim()).toBe("db.internal:15432");
    expect(document.querySelector("[data-status-bar-database]")?.textContent?.trim()).toBe("main");
  });

  it("shows idle status when no connection is active and stays visible when sidebar is collapsed", async () => {
    const connectionStore = useConnectionStore(pinia);
    const queryStore = useQueryStore(pinia);
    connectionStore.connections = [];
    connectionStore.activeConnectionId = null;
    queryStore.tabs = [];
    queryStore.activeTabId = null;

    const onToggleSidebar = vi.fn();
    mountStatusBar({ sidebarOpen: false, onToggleSidebar });
    await nextTick();

    expect(document.querySelector("[data-app-status-bar]")).not.toBeNull();
    expect(document.querySelector("[data-status-bar-connection-dot]")?.getAttribute("data-status")).toBe("idle");
    expect(document.querySelector("[data-status-bar-connection-endpoint]")).toBeNull();
    expect(document.querySelector("[data-status-bar-idle]")?.textContent?.trim()).toBe("No connections yet");

    const toggleBtn = document.querySelector<HTMLButtonElement>("[data-status-bar-sidebar-toggle]");
    expect(toggleBtn).not.toBeNull();
    toggleBtn?.click();
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
  });
});
