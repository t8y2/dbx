// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  checkConnectionHealth: async () => undefined,
  saveSchemaCache: async () => {},
  mqListTenants: async () => [{ name: "tenant" }],
  nacosSidebarSnapshot: async () => ({ namespaces: [{ namespace: "demo" }], accessControl: { listUsers: {}, listRoleBindings: {} } }),
}));

it.each(["mqtt", "mq", "nacos"] as const)("keeps one expanded Queries root across %s reloads and removes it with the last file", async (type) => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  const scripts = useSavedSqlStore();
  store.connections = [{ id: "c", name: "c", db_type: type, host: "localhost", port: 1234, username: "test", password: "", read_only: false }];
  store.connectedIds.add("c");
  store.treeNodes = [{ id: "c", type: "connection", label: "c", connectionId: "c", children: [] }];
  scripts.files = [{ id: "report", name: "report.sql", sql: "select 1", connectionId: "c", database: "", createdAt: "2026-01-01", updatedAt: "2026-01-01" }];
  scripts.treeVersion++;
  await nextTick();
  const roots = () => store.treeNodes[0]!.children!.filter((node) => node.type === "saved-sql-root");
  roots()[0]!.isExpanded = true;
  const reload = () => (type === "mqtt" ? store.loadMqttTopics("c") : type === "mq" ? store.loadMqTenants("c", { force: true }) : store.loadNacosNamespaces("c", { force: true }));
  await reload();
  await reload();
  expect(roots()).toHaveLength(1);
  expect(roots()[0]).toMatchObject({ isExpanded: true, children: [{ label: "report.sql" }] });
  if (type !== "mqtt") expect(store.treeNodes[0]!.children!.some((node) => node.type === (type === "mq" ? "mq-tenant" : "nacos-namespace"))).toBe(true);
  scripts.files = [];
  scripts.treeVersion++;
  await nextTick();
  await reload();
  expect(roots()).toHaveLength(0);
});
