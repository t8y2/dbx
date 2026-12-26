// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const api = vi.hoisted(() => ({ listSchemas: vi.fn(), listObjects: vi.fn(), checkConnectionHealth: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  ...api,
  listPlugins: vi.fn().mockResolvedValue([]),
  listObjectStatistics: vi.fn().mockResolvedValue([]),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  saveSchemaCache: vi.fn().mockResolvedValue(undefined),
  saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
  prewarmConnection: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: ["items"],
    setup:
      (props, { slots }) =>
      () =>
        h(
          "div",
          props.items.map((item: unknown) => slots.default?.({ item })),
        ),
  }),
}));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

type Host = {
  handleRowKeydown(node: TreeNode, event: KeyboardEvent): void;
  openObjectBrowserForNode(node: TreeNode, focusSearch?: boolean): void;
};

const mounted: { app: App; container: HTMLElement }[] = [];

function connection(): ConnectionConfig {
  return {
    id: "object-browser-entry",
    name: "Entry",
    db_type: "mysql",
    database: "app",
    username: "root",
    transport_layers: [],
    visible_databases: ["app", "other"],
  } as unknown as ConnectionConfig;
}

async function mountHost(activeNode: TreeNode) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  const config = connection();
  store.connections = [config];
  store.connectedIds.add(config.id);
  const queries = useQueryStore();
  const runtime = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp({
    setup: () => () => h(SidebarTreeRuntimeHost, { ref: runtime, node: activeNode, depth: 1 }),
  });
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mounted.push({ app, container });
  await nextTick();
  return { host: runtime.value as unknown as Host, queries };
}

function objectsTab(queries: ReturnType<typeof useQueryStore>) {
  return queries.tabs.find((tab) => tab.mode === "objects");
}

function enterEvent() {
  return new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  api.listSchemas.mockResolvedValue([]);
  api.listObjects.mockResolvedValue([]);
});

afterEach(() => {
  for (const { app, container } of mounted.splice(0)) {
    app.unmount();
    container.remove();
  }
});

it("opens the object browser from Enter on a database row", async () => {
  const node: TreeNode = { id: "db:app", label: "app", type: "database", connectionId: "object-browser-entry", database: "app" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await vi.waitFor(() => expect(objectsTab(queries)).toBeDefined());
  expect(objectsTab(queries)?.database).toBe("app");
});

it("opens the object browser for a schema row", async () => {
  const node: TreeNode = { id: "schema:app", label: "public", type: "schema", connectionId: "object-browser-entry", database: "app", schema: "public" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await vi.waitFor(() => expect(objectsTab(queries)).toBeDefined());
  expect(objectsTab(queries)).toMatchObject({ database: "app" });
  expect(objectsTab(queries)?.objectBrowser?.initialObjectFilter).toBeUndefined();
});

it("opens the database browser from Enter on a connection row", async () => {
  const node: TreeNode = { id: "conn:object-browser-entry", label: "Entry", type: "connection", connectionId: "object-browser-entry" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await vi.waitFor(() => expect(queries.tabs.length).toBeGreaterThan(0));
  expect(queries.tabs[0]?.connectionId).toBe("object-browser-entry");
});

it.each([
  ["group-tables", "tables"],
  ["group-views", "views"],
  ["group-materialized-views", "materializedViews"],
  ["group-procedures", "procedures"],
  ["group-functions", "functions"],
  ["group-triggers", "triggers"],
  ["group-events", "events"],
] as const)("Enter on a %s row opens the browser preselecting %s", async (type, filter) => {
  const node: TreeNode = { id: `${type}:app`, label: "分组", type, connectionId: "object-browser-entry", database: "app" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await vi.waitFor(() => expect(objectsTab(queries)).toBeDefined());
  expect(objectsTab(queries)?.objectBrowser?.initialObjectFilter).toBe(filter);
});

it("opens for the pressed node instead of the active row", async () => {
  const activeNode: TreeNode = { id: "db:app", label: "app", type: "database", connectionId: "object-browser-entry", database: "app" };
  const otherDatabase: TreeNode = { id: "db:other", label: "other", type: "database", connectionId: "object-browser-entry", database: "other" };
  const { host, queries } = await mountHost(activeNode);

  host.openObjectBrowserForNode(otherDatabase);

  await vi.waitFor(() => expect(objectsTab(queries)).toBeDefined());
  expect(objectsTab(queries)?.database).toBe("other");
});

it("keeps Enter inert on rows that have no object-browser entry", async () => {
  const node: TreeNode = { id: "table:orders", label: "orders", type: "table", connectionId: "object-browser-entry", database: "app", objectName: "orders" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await nextTick();
  expect(objectsTab(queries)).toBeUndefined();
});

it("keeps Enter inert on table-level trigger groups", async () => {
  const node: TreeNode = { id: "group-triggers:orders", label: "触发器", type: "group-triggers", connectionId: "object-browser-entry", database: "app", tableName: "orders" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await nextTick();
  expect(objectsTab(queries)).toBeUndefined();
});

it("opens a regular closable tab instead of pinning it", async () => {
  const node: TreeNode = { id: "group-tables:app", label: "表", type: "group-tables", connectionId: "object-browser-entry", database: "app" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await vi.waitFor(() => expect(objectsTab(queries)).toBeDefined());
  const tab = objectsTab(queries)!;
  expect(tab.pinned).toBeFalsy();
  queries.closeTab(tab.id);
  expect(objectsTab(queries)).toBeUndefined();
});

it("opens the database browser as a regular closable tab", async () => {
  const node: TreeNode = { id: "conn:object-browser-entry", label: "Entry", type: "connection", connectionId: "object-browser-entry" };
  const { host, queries } = await mountHost(node);

  host.handleRowKeydown(node, enterEvent());

  await vi.waitFor(() => expect(queries.tabs.find((tab) => tab.mode === "databases")).toBeDefined());
  const tab = queries.tabs.find((candidate) => candidate.mode === "databases")!;
  expect(tab.pinned).toBeFalsy();
  queries.closeTab(tab.id);
  expect(queries.tabs.some((candidate) => candidate.mode === "databases")).toBe(false);
});
