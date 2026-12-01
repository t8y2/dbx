// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({
  ensureConnected: vi.fn(),
  redisExecuteCommand: vi.fn(),
  redisClusterMasterNodes: vi.fn(),
  config: { value: null as ConnectionConfig | null },
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: () => mocks.config.value,
  }),
}));
vi.mock("@/lib/backend/api", () => ({
  redisExecuteCommand: mocks.redisExecuteCommand,
  redisClusterMasterNodes: mocks.redisClusterMasterNodes,
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/tabs/tabUiState", () => ({ useTabUiState: () => ({ initialState: {}, track: vi.fn() }) }));
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ setup: () => () => h("i") });
  return {
    Activity: Icon,
    AlertCircle: Icon,
    ChevronDown: Icon,
    ChevronRight: Icon,
    Clock: Icon,
    Database: Icon,
    HardDrive: Icon,
    Info: Icon,
    Loader2: Icon,
    RefreshCw: Icon,
    Search: Icon,
    Target: Icon,
    Terminal: Icon,
    Users: Icon,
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
vi.mock("@/components/ui/input", async () => ({ Input: await passthroughComponent() }));
vi.mock("@/components/ui/select", async () => {
  const component = await passthroughComponent();
  return { Select: component, SelectContent: component, SelectItem: component, SelectTrigger: component, SelectValue: component };
});
vi.mock("@/components/ui/tooltip", async () => {
  const component = await passthroughComponent();
  return { Tooltip: component, TooltipTrigger: component, TooltipContent: component };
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

import RedisDashboard from "@/components/redis/RedisDashboard.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushMountedFetch() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function mountWith(infoText: string, config: Partial<ConnectionConfig>) {
  mocks.config.value = { id: "conn-1", ...config } as ConnectionConfig;
  mocks.redisExecuteCommand.mockReset().mockResolvedValue({ value: infoText });
  app = createApp(RedisDashboard, { connectionId: "conn-1" });
  app.mount(root!);
}

beforeEach(() => {
  mocks.ensureConnected.mockReset().mockResolvedValue(undefined);
  mocks.redisClusterMasterNodes.mockReset().mockResolvedValue([]);
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
  document.body.innerHTML = "";
  mocks.config.value = null;
});

describe("RedisDashboard server identity", () => {
  it("reports Redis with the redis_version for redis servers", async () => {
    mountWith("# Server\r\nredis_version:7.2.5\r\nos:Linux\r\n", { name: "local-redis", db_type: "redis" });
    await flushMountedFetch();

    expect(root!.textContent).toContain("Redis 7.2.5");
    expect(root!.querySelector('[data-db-type="redis"]')).not.toBeNull();
    expect(root!.querySelector('[data-db-type="valkey"]')).toBeNull();
  });

  it("reports Valkey with the real valkey_version when the server advertises it", async () => {
    mountWith("# Server\r\nredis_version:7.2.5\r\nvalkey_version:8.0.2\r\n", { name: "local-valkey", db_type: "redis" });
    await flushMountedFetch();

    expect(root!.textContent).toContain("Valkey 8.0.2");
    expect(root!.textContent).not.toContain("Redis 7.2.5");
    expect(root!.querySelector('[data-db-type="valkey"]')).not.toBeNull();
  });

  it("falls back to the configured valkey profile for servers without valkey_version", async () => {
    mountWith("# Server\r\nredis_version:7.2.5\r\n", { name: "legacy-valkey", db_type: "redis", driver_profile: "valkey" });
    await flushMountedFetch();

    expect(root!.textContent).toContain("Valkey 7.2.5");
    expect(root!.querySelector('[data-db-type="valkey"]')).not.toBeNull();
  });

  it("prefers saved connection metadata when INFO reports no version fields", async () => {
    mountWith("# Server\r\nos:Linux\r\n", {
      name: "info-denied",
      db_type: "redis",
      database_info: { productName: "Valkey", productVersion: "8.1.0" },
    });
    await flushMountedFetch();

    expect(root!.textContent).toContain("Valkey 8.1.0");
    expect(root!.querySelector('[data-db-type="valkey"]')).not.toBeNull();
  });

  it("maps the Valkey 9.2 Throttling and Cluster Info sections to i18n keys", async () => {
    mountWith("# Server\r\nredis_version:9.2.0\r\nvalkey_version:9.2.0\r\n# Throttling\r\nthrottle_info:0\r\n# Cluster Info\r\ncluster_info:foo\r\n# Scripting Engines\r\nengines:lua,js\r\n", {
      name: "valkey92",
      db_type: "redis",
    });
    await flushMountedFetch();

    expect(root!.textContent).toContain("redis.dashboard.sections.throttling");
    expect(root!.textContent).toContain("redis.dashboard.sections.clusterInfo");
    expect(root!.textContent).toContain("redis.dashboard.sections.scriptingEngines");
  });

  it("renders Valkey 8 INFO without the 9.2-only sections", async () => {
    mountWith("# Server\r\nredis_version:7.2.5\r\nvalkey_version:8.0.2\r\n# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0\r\n", {
      name: "valkey8",
      db_type: "redis",
    });
    await flushMountedFetch();

    expect(root!.textContent).toContain("Valkey 8.0.2");
    expect(root!.textContent).not.toContain("redis.dashboard.sections.throttling");
    expect(root!.textContent).not.toContain("redis.dashboard.sections.clusterInfo");
    expect(root!.textContent).not.toContain("redis.dashboard.sections.scriptingEngines");
  });
});
