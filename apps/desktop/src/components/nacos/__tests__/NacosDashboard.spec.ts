// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  ensureConnected: vi.fn(),
  nacosGetDashboard: vi.fn(),
  config: { value: null as ConnectionConfig | null },
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: () => mocks.config.value,
  }),
}));
vi.mock("@/lib/backend/api", () => ({ nacosGetDashboard: mocks.nacosGetDashboard }));
vi.mock("@/lib/tabs/tabUiState", () => ({ useTabUiState: () => ({ initialState: {}, track: vi.fn() }) }));
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ setup: () => () => h("i") });
  return { Activity: Icon, Boxes: Icon, Braces: Icon, Clock: Icon, Cpu: Icon, HardDrive: Icon, Layers3: Icon, Loader2: Icon, Network: Icon, RefreshCcw: Icon, Server: Icon, Users: Icon };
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
vi.mock("@/components/common/MetricCard.vue", async () => ({ default: await passthroughComponent() }));
vi.mock("@/components/chart/MetricLineChart.vue", async () => ({ default: await passthroughComponent() }));
vi.mock("@/components/icons/DatabaseIcon.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { dbType: { type: String, default: undefined } },
      setup: (props: { dbType?: string }) => () => h("span", { "data-db-type": props.dbType ?? "" }),
    }),
  };
});

import NacosDashboard from "@/components/nacos/NacosDashboard.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushMountedFetch() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(() => {
  mocks.ensureConnected.mockReset().mockResolvedValue(undefined);
  mocks.nacosGetDashboard.mockReset().mockResolvedValue({ namespace: "public", nodes: [], warnings: [] });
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

function mountDashboard() {
  app = createApp(NacosDashboard, { connectionId: "nacos-1" });
  app.mount(root!);
}

describe("NacosDashboard server identity", () => {
  it("shows the connection name, Nacos badge and product icon in the header", async () => {
    mocks.config.value = { id: "nacos-1", name: "nacos-prod", db_type: "nacos" } as ConnectionConfig;
    mountDashboard();
    await flushMountedFetch();

    expect(root!.textContent).toContain("nacos-prod");
    expect(root!.textContent).toContain("Nacos");
    expect(root!.textContent).not.toContain("nacos.dashboardTitle");
    expect(root!.textContent).not.toContain("nacos.dashboardAutoRefresh");
    expect(root!.querySelector('[data-db-type="nacos"]')).not.toBeNull();
  });

  it("labels the badge with the version saved by the connection test", async () => {
    mocks.config.value = {
      id: "nacos-1",
      name: "nacos-legacy",
      db_type: "nacos",
      database_info: { productName: "Nacos", productVersion: "2.3.2" },
    } as ConnectionConfig;
    mountDashboard();
    await flushMountedFetch();

    expect(root!.textContent).toContain("Nacos 2.3.2");
  });
});
