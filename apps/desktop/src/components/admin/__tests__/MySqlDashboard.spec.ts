// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { GLOBAL_STATUS_SQL, GLOBAL_VARIABLES_SQL } from "@/lib/database/mysqlServerStatus";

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
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ setup: () => () => h("i") });
  return { Activity: Icon, ArrowDownUp: Icon, ChevronRight: Icon, Clock: Icon, Database: Icon, Gauge: Icon, Loader2: Icon, RefreshCcw: Icon, Search: Icon, Timer: Icon, TriangleAlert: Icon, Users: Icon };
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

import MySqlDashboard from "@/components/admin/MySqlDashboard.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushMountedPolling() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(() => {
  mocks.ensureConnected.mockReset().mockResolvedValue(undefined);
  mocks.executeQuery.mockReset().mockImplementation(async (_connectionId: string, _database: string, sql: string) => ({
    columns: ["Variable_name", "Value"],
    rows: sql === GLOBAL_STATUS_SQL ? [["Queries", "10"]] : [["version", "8.0.11"]],
    affected_rows: 0,
    execution_time_ms: 0,
  }));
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
  app = createApp(MySqlDashboard, { connectionId: "mysql-1", clientSessionId: "tab-dashboard" });
  app.mount(root!);
}

describe("MySqlDashboard session affinity", () => {
  it("uses the dashboard tab session for status and variable polling", async () => {
    mocks.config.value = { id: "mysql-1", name: "MySQL", db_type: "mysql" } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(mocks.ensureConnected).toHaveBeenCalledWith("mysql-1", { skipIfClosedByUser: true });
    expect(mocks.executeQuery).toHaveBeenNthCalledWith(1, "mysql-1", "", GLOBAL_STATUS_SQL, undefined, undefined, { maxRows: 2000, clientSessionId: "tab-dashboard" });
    expect(mocks.executeQuery).toHaveBeenNthCalledWith(2, "mysql-1", "", GLOBAL_VARIABLES_SQL, undefined, undefined, { maxRows: 2000, clientSessionId: "tab-dashboard" });
    expect(mocks.executeQuery).toHaveBeenCalledTimes(2);
  });
});

describe("MySqlDashboard server identity", () => {
  it("shows the connection name, MySQL badge and product icon in the header", async () => {
    mocks.config.value = { id: "mysql-1", name: "prod-mysql", db_type: "mysql" } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("prod-mysql");
    expect(root!.textContent).toContain("MySQL 8.0.11");
    expect(root!.textContent).not.toContain("serverDashboard.title");
    expect(root!.querySelector('[data-db-type="mysql"]')).not.toBeNull();
  });

  it("labels MariaDB-profile connections with the MariaDB icon and name", async () => {
    mocks.config.value = { id: "mysql-1", name: "local-mariadb", db_type: "mysql", driver_profile: "mariadb" } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("MariaDB 8.0.11");
    expect(root!.querySelector('[data-db-type="mariadb"]')).not.toBeNull();
  });

  it("prefers saved connection metadata when the variables result carries no version", async () => {
    mocks.executeQuery.mockImplementation(async (_connectionId: string, _database: string, sql: string) => ({
      columns: ["Variable_name", "Value"],
      rows: sql === GLOBAL_STATUS_SQL ? [["Queries", "10"]] : [["version", ""]],
      affected_rows: 0,
      execution_time_ms: 0,
    }));
    mocks.config.value = {
      id: "mysql-1",
      name: "legacy",
      db_type: "mysql",
      database_info: { productName: "MariaDB", productVersion: "11.4.2-MariaDB" },
    } as ConnectionConfig;
    mountDashboard();
    await flushMountedPolling();

    expect(root!.textContent).toContain("MariaDB 11.4.2-MariaDB");
  });
});
