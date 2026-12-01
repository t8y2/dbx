// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { PG_STATUS_SQL, PG_VARIABLES_SQL } from "@/lib/database/postgresServerStatus";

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
vi.mock("@/composables/useVerticalOverlayScrollbar", async () => {
  const { ref } = await import("vue");
  return {
    useVerticalOverlayScrollbar: () => ({
      hasOverflow: ref(false),
      isScrolling: ref(false),
      isDragging: ref(false),
      thumbStyle: ref({}),
      onScroll: vi.fn(),
      onTrackPointerDown: vi.fn(),
      onThumbPointerDown: vi.fn(),
    }),
  };
});
vi.mock("@/lib/tabs/tabUiState", () => ({ useTabUiState: () => ({ initialState: {}, track: vi.fn() }) }));
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ setup: () => () => h("i") });
  return { Activity: Icon, ArrowDownUp: Icon, Clock: Icon, Database: Icon, Gauge: Icon, Loader2: Icon, RefreshCcw: Icon, Timer: Icon, TriangleAlert: Icon, Users: Icon };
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

import PostgresDashboard from "@/components/admin/PostgresDashboard.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushMountedPolling() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

const STATUS_RESULT = {
  columns: ["connections", "active_connections", "idle_connections", "xact_commit", "xact_rollback", "deadlocks", "temp_files", "uptime_seconds", "blks_hit", "blks_read", "wal_bytes"],
  rows: [["5", "1", "4", "100", "2", "0", "3", "1000", "5000", "10", "2048"]],
  affected_rows: 0,
  execution_time_ms: 0,
};

function variablesResult(version: string) {
  return {
    columns: ["max_connections", "version"],
    rows: [["100", version]],
    affected_rows: 0,
    execution_time_ms: 0,
  };
}

function mockQueries(version: string) {
  // Both the postgres (server_version) and openGauss/KingbaseES (version())
  // drivers select their variables via `current_setting`/`version()`; the
  // status SQL always starts with a WITH clause.
  mocks.executeQuery.mockImplementation(async (_connectionId: string, _database: string, sql: string) => (sql === PG_STATUS_SQL || sql.startsWith("WITH") ? STATUS_RESULT : variablesResult(version)));
}

function mountDashboard() {
  app = createApp(PostgresDashboard, { connectionId: "pg-1" });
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

describe("PostgresDashboard server identity", () => {
  it("shows the connection name, PostgreSQL badge and product icon in the header", async () => {
    mockQueries("16.4");
    mocks.config.value = { id: "pg-1", name: "pg-prod", db_type: "postgres" } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("pg-prod");
    expect(root!.textContent).toContain("PostgreSQL 16.4");
    expect(root!.textContent).not.toContain("serverDashboard.title");
    expect(root!.querySelector('[data-db-type="postgres"]')).not.toBeNull();
    expect(mocks.executeQuery).toHaveBeenCalledWith("pg-1", "", PG_VARIABLES_SQL, undefined, undefined, { maxRows: 2000 });
  });

  it("renders long openGauss version() strings without double-prefixing the product", async () => {
    mockQueries("PostgreSQL 9.2.4 (openGauss 5.0.0 build 92a5a3d3) compiled at 2024-01-01 00:00:00");
    mocks.config.value = { id: "pg-1", name: "gauss-prod", db_type: "opengauss" } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("PostgreSQL 9.2.4");
    expect(root!.textContent).not.toContain("openGauss PostgreSQL");
    expect(root!.querySelector('[data-db-type="opengauss"]')).not.toBeNull();
  });

  it("prefers saved connection metadata when the variables result carries no version", async () => {
    mockQueries("");
    mocks.config.value = {
      id: "pg-1",
      name: "warehouse",
      db_type: "postgres",
      database_info: { productName: "Greenplum", productVersion: "6.23" },
    } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("Greenplum 6.23");
  });
});
