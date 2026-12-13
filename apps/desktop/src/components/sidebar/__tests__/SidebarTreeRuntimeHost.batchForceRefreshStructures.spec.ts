// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { buildSidebarMenuLayout } from "@/lib/sidebar/sidebarMenuLayout";
import type { TreeNode } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]) };
});

import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";

const connections = [
  { id: "mysql", name: "MySQL", db_type: "mysql", host: "localhost", port: 3306, username: "root", password: "" },
  { id: "postgres", name: "Postgres", db_type: "postgres", host: "localhost", port: 5432, username: "postgres", password: "" },
  { id: "sqlite", name: "SQLite", db_type: "sqlite", host: "", port: 0, username: "", password: "", database: "/tmp/app.db" },
  { id: "oracle", name: "Oracle", db_type: "oracle", host: "localhost", port: 1521, username: "scott", password: "", database: "ORCL" },
  { id: "sqlserver", name: "SQL Server", db_type: "sqlserver", host: "localhost", port: 1433, username: "sa", password: "" },
  { id: "redis", name: "Redis", db_type: "redis", host: "localhost", port: 6379, username: "", password: "" },
  { id: "mongodb", name: "MongoDB", db_type: "mongodb", host: "localhost", port: 27017, username: "", password: "" },
  { id: "kafka", name: "Kafka", db_type: "mq", driver_profile: "kafka", host: "localhost", port: 9092, username: "", password: "" },
  { id: "mqtt", name: "MQTT", db_type: "mqtt", host: "localhost", port: 1883, username: "", password: "" },
  { id: "hbase", name: "HBase", db_type: "hbase", host: "localhost", port: 9090, username: "", password: "" },
  { id: "neo4j", name: "Neo4j", db_type: "neo4j", host: "localhost", port: 7687, username: "neo4j", password: "" },
  { id: "milvus", name: "Milvus", db_type: "milvus", host: "localhost", port: 19530, username: "", password: "" },
];

const mountedApps: App<Element>[] = [];
const tr = (key: string) => i18n.global.t(key);

async function mountHost() {
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().connections = connections as never;
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const initialNode: TreeNode = { id: "mysql:shop", type: "database", label: "shop", connectionId: "mysql", database: "shop" };
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: initialNode, depth: 0 }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(root);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  return host.value as { buildContextMenu(node: TreeNode): ContextMenuItem[] };
}

const findForceRefreshItem = (items: readonly ContextMenuItem[]) => items.find((entry) => entry.sidebarActionId === "contextMenu.forceRefreshTableStructures" || entry.label === tr("contextMenu.forceRefreshTableStructures"));

describe("SidebarTreeRuntimeHost batch force refresh table structures context menu", () => {
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("shows Force Refresh Table Structures on relational database, schema, and group-tables nodes in both full and grouped layouts", async () => {
    const host = await mountHost();

    const mysqlDb: TreeNode = { id: "mysql:shop", type: "database", label: "shop", connectionId: "mysql", database: "shop" };
    const mysqlTables: TreeNode = { id: "mysql:shop:tables", type: "group-tables", label: "Tables", connectionId: "mysql", database: "shop" };
    const pgDb: TreeNode = { id: "postgres:app", type: "database", label: "app", connectionId: "postgres", database: "app" };
    const pgSchema: TreeNode = { id: "postgres:app:public", type: "schema", label: "public", connectionId: "postgres", database: "app", schema: "public" };
    const pgTables: TreeNode = { id: "postgres:app:public:tables", type: "group-tables", label: "Tables", connectionId: "postgres", database: "app", schema: "public" };
    const oracleSchema: TreeNode = { id: "oracle:ORCL:SCOTT", type: "schema", label: "SCOTT", connectionId: "oracle", database: "ORCL", schema: "SCOTT" };

    for (const node of [mysqlDb, mysqlTables, pgDb, pgSchema, pgTables, oracleSchema]) {
      const items = host.buildContextMenu(node);
      expect(findForceRefreshItem(items), `missing on ${node.id}`).toBeDefined();
    }

    // Grouped layout surfaces it at top-level right after Refresh on database & schema scopes.
    const groupedDb = buildSidebarMenuLayout(host.buildContextMenu(mysqlDb), "database", "grouped", [], tr);
    expect(findForceRefreshItem(groupedDb)).toBeDefined();
    const groupedSchema = buildSidebarMenuLayout(host.buildContextMenu(pgSchema), "schema", "grouped", [], tr);
    expect(findForceRefreshItem(groupedSchema)).toBeDefined();
  });

  it("hides Force Refresh Table Structures on non-relational databases and non-container nodes", async () => {
    const host = await mountHost();

    const hiddenNodes: TreeNode[] = [
      { id: "redis:0", type: "redis-db", label: "db0", connectionId: "redis", database: "0" },
      { id: "mongodb:shop", type: "mongo-db", label: "shop", connectionId: "mongodb", database: "shop" },
      { id: "kafka:default", type: "database", label: "default", connectionId: "kafka", database: "default" },
      { id: "mqtt:default", type: "database", label: "default", connectionId: "mqtt", database: "default" },
      { id: "hbase:ns", type: "database", label: "default", connectionId: "hbase", database: "default" },
      { id: "hbase:ns:tables", type: "group-tables", label: "Tables", connectionId: "hbase", database: "default" },
      { id: "neo4j:neo4j", type: "database", label: "neo4j", connectionId: "neo4j", database: "neo4j" },
      { id: "milvus:default", type: "vector-database", label: "default", connectionId: "milvus", database: "default" },
      { id: "sqlserver:linked:app", type: "database", label: "app", connectionId: "sqlserver", database: "app", linkedServer: "REMOTE_SRV" },
      { id: "mysql:shop:users", type: "table", label: "users", connectionId: "mysql", database: "shop", tableName: "users" },
      { id: "mysql:shop:views", type: "group-views", label: "Views", connectionId: "mysql", database: "shop" },
    ];

    for (const node of hiddenNodes) {
      const items = host.buildContextMenu(node);
      expect(findForceRefreshItem(items), `unexpectedly shown on ${node.id}`).toBeUndefined();
    }
  });
});
