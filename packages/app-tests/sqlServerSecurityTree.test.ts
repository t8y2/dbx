import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, test } from "vitest";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";
import { useSettingsStore } from "../../apps/desktop/src/stores/settingsStore.ts";
import { sidebarTreeDisplayLabel } from "../../apps/desktop/src/lib/sidebar/sidebarTreeLabel.ts";
import { treeNodeRowAction, treeNodeRowDoubleClickAction } from "../../apps/desktop/src/lib/sidebar/treeNodeClick.ts";
import { canTreeNodeExpand } from "../../apps/desktop/src/lib/sidebar/sidebarTreeItemLayout.ts";
import type { ConnectionConfig, TreeNode } from "../../apps/desktop/src/types/database.ts";

const ID = "mssql";
const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let requests: URL[] = [];
let savedCaches: string[] = [];
let listings: Record<string, unknown> = {};
let sidebarDatabases: unknown = null;

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
const listing = (...names: string[]) => ({ items: names.map((name) => ({ name, type_desc: "SQL_LOGIN", detail: null, disabled: false })), unavailable: null, limited: false });

beforeEach(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k), clear: () => values.clear() },
  });
  requests = [];
  savedCaches = [];
  listings = {};
  sidebarDatabases = null;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/schema/sqlserver/security-items") {
      requests.push(url);
      return json(listings[url.searchParams.get("kind")!] ?? listing());
    }
    if (url.pathname === "/api/schema/sqlserver/sidebar-databases") return json(sidebarDatabases);
    if (url.pathname === "/api/schema/databases") return json([{ name: "app" }]);
    if (url.pathname === "/api/schema/schemas") return json(["dbo", "sales"]);
    if (url.pathname === "/api/schema/sqlserver/linked-servers") return json([]);
    if (url.pathname.includes("cache") && init?.body) savedCaches.push(String(init.body));
    return json(null);
  }) as typeof fetch;
  setActivePinia(createPinia());
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

function setup(options: { simple?: boolean; config?: Partial<ConnectionConfig> } = {}) {
  const store = useConnectionStore();
  if (options.simple) useSettingsStore().editorSettings.sidebarObjectDisplay = "simple";
  store.addEphemeralConnection({ id: ID, name: "MSSQL", db_type: "sqlserver", host: "127.0.0.1", port: 1433, username: "u", password: "", ...options.config } as ConnectionConfig);
  store.connectedIds.add(ID);
  if (!store.treeNodes.some((node) => node.id === ID)) store.treeNodes.push({ id: ID, label: "MSSQL", type: "connection", connectionId: ID, isExpanded: false, children: [] });
  return store;
}

function find(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    const hit = node.id === id ? node : find(node.children ?? [], id);
    if (hit) return hit;
  }
}

const SERVER = `${ID}:__sqlserver_security`;
const DATABASE = `${ID}:app:__sqlserver_security`;

test("adds one security folder per connection and one per database", async () => {
  const store = setup();
  await store.loadDatabases(ID);
  await store.loadSqlServerDatabaseObjects(ID, "app");

  const connection = find(store.treeNodes, ID)!;
  assert.equal(connection.children!.at(-1)!.id, SERVER);
  assert.deepEqual(
    find(store.treeNodes, SERVER)!.children!.map((node) => node.sqlServerSecurityKind),
    ["logins", "server_roles", "credentials"],
  );
  assert.deepEqual(
    find(store.treeNodes, `${ID}:app`)!
      .children!.map((node) => node.type)
      .filter((type) => type !== "saved-sql-root"),
    ["schema", "schema", "sqlserver-security"],
  );
  assert.deepEqual(
    find(store.treeNodes, DATABASE)!.children!.map((node) => node.sqlServerSecurityKind),
    ["users", "database_roles", "application_roles", "schemas"],
  );
  assert.equal(requests.length, 0, "building the folders must not query the server");
});

test("an offline database loses its security folder until it is back online", async () => {
  const databases = (state: number) => [{ name: "app", sqlserver_status: { state, user_access: 0, is_read_only: false } }];
  sidebarDatabases = databases(0);
  const store = setup();
  await store.loadDatabases(ID);
  await store.loadTreeNodeChildren(find(store.treeNodes, `${ID}:app`)!);
  assert.ok(find(store.treeNodes, DATABASE));

  sidebarDatabases = databases(6);
  await store.loadDatabases(ID, { force: true });
  await store.loadTreeNodeChildren(find(store.treeNodes, `${ID}:app`)!);
  assert.equal(find(store.treeNodes, `${ID}:app`)!.sqlServerStatus!.state, 6);
  assert.equal(find(store.treeNodes, DATABASE), undefined);
  assert.ok(find(store.treeNodes, SERVER), "the server folder stays");

  sidebarDatabases = databases(0);
  await store.loadDatabases(ID, { force: true });
  await store.loadTreeNodeChildren(find(store.treeNodes, `${ID}:app`)!);
  assert.ok(find(store.treeNodes, DATABASE));
});

test("simple mode and the legacy driver keep their previous layout", async () => {
  for (const options of [{ simple: true }, { config: { driver_profile: "sqlserver-legacy" } }]) {
    setActivePinia(createPinia());
    const store = setup(options);
    await store.loadDatabases(ID);
    await store.loadSqlServerDatabaseObjects(ID, "app");
    assert.ok(find(store.treeNodes, `${ID}:app`)!.children!.length > 0);
    assert.equal(find(store.treeNodes, SERVER), undefined);
    assert.equal(find(store.treeNodes, DATABASE), undefined);
  }
});

test("groups load with the right scope, refresh, and never reach the persisted cache", async () => {
  listings = { logins: listing("alice", "DOM\\bob"), users: listing("app_user") };
  const store = setup();
  await store.loadDatabases(ID);
  await store.loadSqlServerDatabaseObjects(ID, "app");

  await store.loadTreeNodeChildren(find(store.treeNodes, `${SERVER}:logins`)!);
  await store.loadTreeNodeChildren(find(store.treeNodes, `${DATABASE}:users`)!);
  assert.deepEqual(
    requests.map((url) => [url.searchParams.get("kind"), url.searchParams.get("database")]),
    [
      ["logins", null],
      ["users", "app"],
    ],
  );
  const logins = find(store.treeNodes, `${SERVER}:logins`)!;
  assert.deepEqual(
    logins.children!.map((node) => node.label),
    ["alice", "DOM\\bob"],
  );
  assert.equal(logins.objectCount, 2);

  // Reloading the databases rebuilds the folder; a loaded group must not turn into an empty shell.
  await store.loadDatabases(ID, { force: true });
  assert.equal(find(store.treeNodes, `${SERVER}:logins`)!.children!.length, 2);

  listings.logins = listing("alice", "DOM\\bob", "carol");
  await store.refreshTreeNode(find(store.treeNodes, `${SERVER}:logins`)!);
  assert.equal(find(store.treeNodes, `${SERVER}:logins`)!.children!.length, 3);

  listings.logins = listing("alice");
  await store.refreshTreeNode(find(store.treeNodes, SERVER)!);
  assert.deepEqual(
    find(store.treeNodes, `${SERVER}:logins`)!.children!.map((node) => node.label),
    ["alice"],
  );

  assert.ok(savedCaches.length > 0);
  for (const body of savedCaches) assert.ok(!body.includes("sqlserver-security") && !body.includes("alice"), body);
});

test("explains missing permissions, unsupported servers and partial lists", async () => {
  listings = {
    logins: { ...listing("me"), limited: true },
    server_roles: { items: [], unavailable: "permission_denied", limited: false },
    credentials: { items: [], unavailable: "unsupported", limited: false },
  };
  const store = setup();
  await store.loadDatabases(ID);
  const labels = async (kind: string) => {
    await store.loadTreeNodeChildren(find(store.treeNodes, `${SERVER}:${kind}`)!);
    return find(store.treeNodes, `${SERVER}:${kind}`)!.children!.map((node) => sidebarTreeDisplayLabel(node, (key) => `t:${key}`));
  };
  assert.deepEqual(await labels("logins"), ["t:sqlServerSecurity.notices.limited", "me"]);
  assert.deepEqual(await labels("server_roles"), ["t:sqlServerSecurity.notices.permission_denied"]);
  assert.deepEqual(await labels("credentials"), ["t:sqlServerSecurity.notices.unsupported"]);
});

test("items open details, notices do nothing", () => {
  assert.equal(canTreeNodeExpand("sqlserver-security-item"), false);
  assert.equal(treeNodeRowAction("sqlserver-security-item", false, "single"), "open-sqlserver-security-details");
  assert.equal(treeNodeRowDoubleClickAction("sqlserver-security-item", false, "double"), "open-sqlserver-security-details");
  assert.equal(treeNodeRowAction("sqlserver-security-notice", canTreeNodeExpand("sqlserver-security-notice"), "single"), "none");
  assert.equal(treeNodeRowAction("sqlserver-security-group", true, "single"), "toggle");
});

test("every locale names the whole security area", async () => {
  const locales = ["az", "en", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"];
  const keys = (value: object, prefix = ""): string[] => Object.entries(value).flatMap(([key, child]) => (typeof child === "object" ? keys(child, `${prefix}${key}.`) : [`${prefix}${key}`]));
  const messages = await Promise.all(locales.map(async (locale) => (await import(`../../apps/desktop/src/i18n/locales/${locale}.ts`)).default.sqlServerSecurity));
  const expected = keys(messages[1]);
  messages.forEach((message, index) => assert.deepEqual(keys(message), expected, locales[index]));
});

test("built-in objects are marked, so that the menu offers no delete for them", async () => {
  const logins = listing("sa", "alice");
  Object.assign(logins.items[0]!, { built_in: true });
  listings = { logins };
  const store = setup();
  await store.loadDatabases(ID);
  await store.loadTreeNodeChildren(find(store.treeNodes, `${SERVER}:logins`)!);
  assert.deepEqual(
    find(store.treeNodes, `${SERVER}:logins`)!.children!.map((node) => [node.label, !!node.sqlServerSecurityBuiltIn]),
    [
      ["sa", true],
      ["alice", false],
    ],
  );
});
