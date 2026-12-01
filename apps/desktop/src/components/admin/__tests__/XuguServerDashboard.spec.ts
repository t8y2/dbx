// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  ensureConnected: vi.fn(),
  executeQuery: vi.fn(),
  config: { value: null as ConnectionConfig | null },
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: () => mocks.config.value,
  }),
}));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.executeQuery }));
vi.mock("@/lib/tabs/tabUiState", () => ({ useTabUiState: () => ({ initialState: {}, track: vi.fn() }) }));
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ setup: () => () => h("i") });
  return { Activity: Icon, AlertTriangle: Icon, Clock: Icon, Database: Icon, HardDrive: Icon, Loader2: Icon, RefreshCcw: Icon, Server: Icon, Users: Icon };
});

async function passthroughComponent() {
  const { defineComponent, h } = await import("vue");
  return defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
}

vi.mock("@/components/ui/button", async () => ({ Button: await passthroughComponent() }));
vi.mock("@/components/ui/badge", async () => ({ Badge: await passthroughComponent() }));
vi.mock("@/components/ui/select", async () => {
  const component = await passthroughComponent();
  return { Select: component, SelectContent: component, SelectItem: component, SelectTrigger: component, SelectValue: component };
});
vi.mock("@/components/icons/DatabaseIcon.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { dbType: { type: String, default: undefined } },
      setup: (props: { dbType?: string }) => () => h("span", { "data-db-type": props.dbType ?? "" }),
    }),
  };
});

import XuguServerDashboard from "@/components/admin/XuguServerDashboard.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushMountedPolling() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

const EMPTY_RESULT = { columns: [] as string[], rows: [] as unknown[][], affected_rows: 0, execution_time_ms: 0 };

function mockQueries(version: string | null) {
  // XUGU_VERSION_SQL selects VERSION(); every other dashboard query tolerates
  // an empty result. A null version rejects the VERSION() query.
  mocks.executeQuery.mockImplementation(async (_connectionId: string, _database: string, sql: string) => {
    if (sql.includes("VERSION()")) {
      if (version === null) throw new Error("version unavailable");
      return { ...EMPTY_RESULT, columns: ["VERSION"], rows: [[version]] };
    }
    return EMPTY_RESULT;
  });
}

function mountDashboard() {
  app = createApp(XuguServerDashboard, { connectionId: "xugu-1" });
  app.mount(root!);
}

beforeEach(() => {
  mocks.ensureConnected.mockReset().mockResolvedValue(undefined);
  mocks.executeQuery.mockReset();
  mocks.config.value = null;
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
  document.body.innerHTML = "";
});

describe("XuguServerDashboard server identity", () => {
  it("shows the connection name, XuguDB badge and product icon in the header", async () => {
    mockQueries("12.0.0");
    mocks.config.value = { id: "xugu-1", name: "xugu-prod", db_type: "xugu" } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("xugu-prod");
    expect(root!.textContent).toContain("XuguDB 12.0.0");
    expect(root!.textContent).not.toContain("xuguServerDashboard.title");
    expect(root!.querySelector('[data-db-type="xugu"]')).not.toBeNull();
  });

  it("falls back to saved connection metadata when VERSION() is unavailable", async () => {
    mockQueries(null);
    mocks.config.value = {
      id: "xugu-1",
      name: "xugu-legacy",
      db_type: "xugu",
      database_info: { productName: "XuguDB", productVersion: "12.1.0" },
    } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("XuguDB 12.1.0");
  });
});
