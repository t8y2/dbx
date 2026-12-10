// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { QueryEditorProps } from "../queryEditorTypes";

vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
  readTextFromClipboard: vi.fn().mockResolvedValue(""),
}));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function connectionConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "conn-pg",
    name: "Postgres Demo",
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "shop",
    username: "postgres",
    transport_layers: [],
    ...overrides,
  } as unknown as ConnectionConfig;
}

function demoTreeNodes(connectionId: string): TreeNode[] {
  return [
    {
      id: connectionId,
      label: "Postgres Demo",
      type: "connection",
      connectionId,
      children: [
        {
          id: `${connectionId}:shop`,
          label: "shop",
          type: "database",
          connectionId,
          database: "shop",
          children: [
            { id: `${connectionId}:shop:public:orders`, label: "orders", type: "table", connectionId, database: "shop", schema: "public" },
            { id: `${connectionId}:shop:reporting:orders`, label: "orders", type: "table", connectionId, database: "shop", schema: "reporting" },
            { id: `${connectionId}:shop:public:v_orders`, label: "v_orders", type: "view", connectionId, database: "shop", schema: "public" },
          ],
        },
      ],
    },
  ];
}

async function mountEditor(options: { sql: string; connection?: ConnectionConfig; treeNodes?: TreeNode[]; props?: Partial<QueryEditorProps> }) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.editorSettings.sidebarMenuLayout = "full";
  const connectionStore = useConnectionStore();
  const readOnlyUnlockStore = useReadOnlyUnlockStore();
  const connection = options.connection ?? connectionConfig();
  connectionStore.connections = [connection];
  connectionStore.treeNodes = options.treeNodes ?? demoTreeNodes(connection.id);

  const props = reactive<QueryEditorProps>({
    modelValue: options.sql,
    tabId: "context-menu-import-data",
    connectionId: connection.id,
    database: "shop",
    schema: "public",
    databaseType: connection.db_type,
    dialect: "postgres",
    autoFocus: false,
    ...options.props,
  });
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const emitted: SqlObjectNavigationTarget[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        ref: editor,
        onImportTableData: (target: SqlObjectNavigationTarget) => emitted.push(target),
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const posAtCoords = vi.spyOn(EditorView.prototype, "posAtCoords");

  const openMenuAt = async (position: number | null) => {
    posAtCoords.mockReturnValue(position);
    host.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
    await nextTick();
  };

  return { host, props, emitted, connectionStore, readOnlyUnlockStore, openMenuAt };
}

function findImportButton() {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((candidate) => candidate.textContent?.includes("contextMenu.importData"));
}

describe("QueryEditor context-menu Import Data (#16610)", () => {
  it("offers Import Data on a resolved table and emits its full database/schema/table target", async () => {
    const sql = "SELECT id FROM orders JOIN reporting.orders r ON r.id = orders.id";
    const { emitted, openMenuAt } = await mountEditor({ sql });

    await openMenuAt(sql.indexOf("orders") + 2);
    const importButton = findImportButton();
    expect(importButton).toBeDefined();
    expect(importButton!.disabled).toBe(false);
    importButton!.click();
    await nextTick();

    expect(emitted).toEqual([{ name: "orders", database: "shop", schema: "public", type: "table" }]);

    await openMenuAt(sql.indexOf("reporting.orders") + "reporting.".length + 2);
    const crossSchemaButton = findImportButton();
    expect(crossSchemaButton).toBeDefined();
    crossSchemaButton!.click();
    await nextTick();

    expect(emitted[1]).toEqual({ name: "orders", database: "shop", schema: "reporting", type: "table" });
  });

  it("keeps Import Data for INSERT INTO table(cols) while hiding it for routine calls, views, columns, keywords, and whitespace", async () => {
    const sql = "INSERT INTO orders(id) SELECT orders(1), id FROM v_orders   ";
    const { emitted, openMenuAt } = await mountEditor({ sql });

    await openMenuAt(sql.indexOf("orders(id)") + 2);
    const insertTargetButton = findImportButton();
    expect(insertTargetButton).toBeDefined();
    insertTargetButton!.click();
    await nextTick();
    expect(emitted).toEqual([{ name: "orders", database: "shop", schema: "public", type: "table" }]);

    for (const [label, position] of [
      ["routine call with same name as table", sql.indexOf("orders(1)") + 2],
      ["view target", sql.indexOf("v_orders") + 2],
      ["unresolved column identifier", sql.indexOf(", id") + 3],
      ["SQL keyword", sql.indexOf("SELECT") + 2],
      ["plain whitespace", sql.length - 1],
    ] as const) {
      await openMenuAt(position);
      expect(findImportButton(), label).toBeUndefined();
    }
  });

  it("hides Import Data on read-only connections until write access is temporarily unlocked", async () => {
    const sql = "SELECT * FROM orders";
    const connection = connectionConfig({ id: "conn-ro", read_only: true });
    const { emitted, readOnlyUnlockStore, openMenuAt } = await mountEditor({ sql, connection });

    await openMenuAt(sql.indexOf("orders") + 2);
    expect(findImportButton()).toBeUndefined();

    readOnlyUnlockStore.rememberWindow(connection.id, 60_000);
    await openMenuAt(sql.indexOf("orders") + 2);
    const unlockedButton = findImportButton();
    expect(unlockedButton).toBeDefined();
    unlockedButton!.click();
    await nextTick();

    expect(emitted).toEqual([{ name: "orders", database: "shop", schema: "public", type: "table" }]);
  });

  it("hides Import Data for database engines that do not advertise table import capability", async () => {
    const sql = "SELECT * FROM orders";
    const connection = connectionConfig({ id: "conn-neo4j", db_type: "neo4j" });
    const { openMenuAt } = await mountEditor({ sql, connection });

    await openMenuAt(sql.indexOf("orders") + 2);
    expect(findImportButton()).toBeUndefined();
  });
});
