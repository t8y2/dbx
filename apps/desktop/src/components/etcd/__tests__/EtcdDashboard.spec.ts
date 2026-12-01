// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  etcdStatus: vi.fn(),
  config: { value: null as ConnectionConfig | null },
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => mocks.config.value,
  }),
}));
vi.mock("@/lib/backend/api", () => ({ etcdStatus: mocks.etcdStatus }));
vi.mock("@/lib/tabs/tabUiState", () => ({ useTabUiState: () => ({ initialState: {}, track: vi.fn() }) }));
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ setup: () => () => h("i") });
  return {
    Activity: Icon,
    AlertTriangle: Icon,
    CheckCircle2: Icon,
    Clock: Icon,
    Clock3: Icon,
    Cpu: Icon,
    Database: Icon,
    Eye: Icon,
    Gauge: Icon,
    HardDrive: Icon,
    KeyRound: Icon,
    Loader2: Icon,
    Network: Icon,
    Radio: Icon,
    RefreshCcw: Icon,
    RefreshCw: Icon,
    Server: Icon,
  };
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

import EtcdDashboard from "@/components/etcd/EtcdDashboard.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushMountedFetch() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function member(overrides: Record<string, unknown> = {}) {
  return {
    endpoint: "http://127.0.0.1:2379",
    memberId: "1",
    name: "node1",
    version: "3.5.21",
    learner: false,
    reachable: true,
    errors: [],
    dbSize: "20480",
    dbSizeInUse: "16384",
    ...overrides,
  };
}

function statusResponse(members: unknown[], metrics: unknown = null) {
  return { clusterId: "99", revision: "42", leaderId: "1", keyCount: "3", alarms: [], members, metrics };
}

function mountDashboard() {
  app = createApp(EtcdDashboard, { connectionId: "etcd-1" });
  app.mount(root!);
}

beforeEach(() => {
  mocks.etcdStatus.mockReset();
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

describe("EtcdDashboard server identity", () => {
  it("shows the connection name, etcd badge and product icon in the header", async () => {
    mocks.etcdStatus.mockResolvedValue(statusResponse([member()]));
    mocks.config.value = { id: "etcd-1", name: "etcd-prod", db_type: "etcd" } as ConnectionConfig;
    mountDashboard();
    await flushMountedFetch();

    expect(root!.textContent).toContain("etcd-prod");
    expect(root!.textContent).toContain("etcd 3.5.21");
    expect(root!.textContent).not.toContain("etcd.dashboard.title");
    expect(root!.querySelector('[data-db-type="etcd"]')).not.toBeNull();
  });

  it("falls back to the first member version when no member is reachable", async () => {
    mocks.etcdStatus.mockResolvedValue(statusResponse([member({ reachable: false, errors: ["connection refused"], version: "3.4.0" })]));
    mocks.config.value = { id: "etcd-1", name: "offline", db_type: "etcd" } as ConnectionConfig;
    mountDashboard();
    await flushMountedFetch();

    expect(root!.textContent).toContain("etcd 3.4.0");
  });

  it("prefers the Prometheus server version when metrics are available", async () => {
    mocks.etcdStatus.mockResolvedValue(statusResponse([member()], { available: true, serverVersion: "3.5.9" }));
    mocks.config.value = { id: "etcd-1", name: "metrics-on", db_type: "etcd" } as ConnectionConfig;
    mountDashboard();
    await flushMountedFetch();

    expect(root!.textContent).toContain("etcd 3.5.9");
    expect(root!.textContent).not.toContain("etcd 3.5.21");
  });
});
