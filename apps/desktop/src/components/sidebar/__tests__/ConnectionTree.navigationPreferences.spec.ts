// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import ConnectionTree from "@/components/sidebar/ConnectionTree.vue";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return { ...actual, listPlugins: vi.fn().mockResolvedValue([]), saveSidebarLayout: vi.fn().mockResolvedValue(undefined) };
});

const apps: App[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function mountTree(dbType: ConnectionConfig["db_type"]) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  store.addEphemeralConnection({ id: "catalogs", name: "Catalog connection", db_type: dbType, host: "localhost", port: 5432, username: "owner", password: "", database: "configured" });
  store.treeNodes = [{ id: "catalogs", type: "connection", connectionId: "catalogs", label: "Catalog connection", isExpanded: true, children: [{ id: "actual-db", type: "database", connectionId: "catalogs", database: "actual", label: "Actual catalog" }] }];
  store.connectedIds.add("catalogs");
  const ensureConnected = vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  useSettingsStore().editorSettings.sidebarMenuLayout = "grouped";
  const element = document.createElement("div");
  document.body.appendChild(element);
  const app = createApp(ConnectionTree).use(pinia).use(i18n);
  app.mount(element);
  apps.push(app);
  await nextTick();
  return { store, ensureConnected };
}

async function clickMenuItem(nodeId: string, labelKey: string, group?: string) {
  const row = document.querySelector(`[data-node-id="${nodeId}"]`);
  expect(row).not.toBeNull();
  row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }));
  if (group) {
    await vi.waitFor(() => expect(document.querySelector(`[data-menu-action="${group}"]`)).not.toBeNull());
    document.querySelector<HTMLButtonElement>(`[data-menu-action="${group}"]`)!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await nextTick();
  }
  const label = i18n.global.t(labelKey);
  const item = await vi.waitFor(() => {
    const button = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((entry) => entry.textContent?.trim() === label);
    expect(button, `missing menu item: ${label}`).toBeDefined();
    return button!;
  });
  item.click();
  await nextTick();
}

describe("navigation preference shortcuts", () => {
  it("renders grouped objects next to the schema selector after search projection", async () => {
    const { store } = await mountTree("postgres");
    vi.spyOn(store, "changeRelationalNavigationSelection").mockResolvedValue(undefined);
    useSettingsStore().editorSettings.sidebarObjectDisplay = "grouped";
    const database = store.treeNodes[0].children![0];
    database.isExpanded = true;
    const scope = { connectionId: "catalogs", database: "actual", schema: "public" };
    database.children = [
      {
        ...scope,
        id: "actual-public",
        label: "public",
        type: "schema",
        children: [
          { ...scope, id: "tables", type: "group-tables", label: "tree.tables", children: [] },
          { ...scope, id: "views", type: "group-views", label: "tree.views", children: [] },
          { ...scope, id: "procedures", type: "group-procedures", label: "tree.procedures", children: [] },
        ],
      },
    ];
    await nextTick();
    const rows = [...document.querySelectorAll<HTMLElement>("[data-node-id]")].map((row) => row.dataset.nodeId!);
    expect(document.querySelector('select[aria-label="Schema"]')).not.toBeNull();
    for (const type of ["group-tables", "group-views", "group-procedures"]) {
      expect(rows.some((id) => id.startsWith("__relational_navigation:") && id.includes(type))).toBe(true);
    }
  });

  it.each([
    { dbType: "oracle", node: "catalogs", label: "visibleSchemas.title", catalog: undefined },
    { dbType: "postgres", node: "actual-db", label: "visibleSchemas.title", catalog: "actual" },
    { dbType: "mysql", node: "catalogs", label: "contextMenu.configureVisibleObjects", catalog: undefined },
  ] as const)("edits the connection from the $dbType $node $label menu item", async ({ dbType, node, label, catalog }) => {
    const { store, ensureConnected } = await mountTree(dbType);
    await clickMenuItem(node, label, "menu.navigation.view");

    expect(store.editingConnectionId).toBe("catalogs");
    expect(store.editingVisibleSchemaDatabase).toBe(catalog);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(ensureConnected).not.toHaveBeenCalled();
  });

  it("opens ordinary menu customization without opening connection editing", async () => {
    const { store } = await mountTree("postgres");
    await clickMenuItem("actual-db", "menuCustomization.customize");

    const title = i18n.global.t("menuCustomization.navigationTitle");
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(title));
    expect(store.editingConnectionId).toBeNull();
  });
});
