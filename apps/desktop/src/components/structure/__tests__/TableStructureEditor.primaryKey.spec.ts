// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { createPinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import { readOracleIndexSnapshot } from "@/lib/database/oracleConstraints";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  getColumns: vi.fn(),
  listIndexes: vi.fn(async () => []),
  listConstraints: vi.fn(),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  getTablePartitioning: vi.fn(),
  getTableComment: vi.fn(async () => null),
  executeQuery: vi.fn(async () => ({ columns: [], rows: [] })),
}));
vi.mock("@/lib/database/oracleConstraints", async (original) => ({
  ...(await original<typeof import("@/lib/database/oracleConstraints")>()),
  readOracleIndexSnapshot: vi.fn(async () => ({ indexes: [], columns: [], userColumns: [] })),
}));
vi.mock("@/lib/metadata/objectMetadataCache", async (original) => ({
  ...(await original<typeof import("@/lib/metadata/objectMetadataCache")>()),
  loadObjectMetadataFacet: async (_request: unknown, _facet: string, load: () => Promise<unknown>) => ({ value: await load(), cacheStatus: "remote" }),
}));

const names = ["ID", "TENANT"];
const columns = names.map((name) => ({ name, data_type: "NUMBER", is_nullable: false, is_primary_key: true, column_default: null, extra: null }));
const pk = { name: "PK_ITEMS", constraint_type: "PRIMARY KEY", columns: names, definition: "", ref_columns: [] };

afterEach(() => {
  vi.useRealTimers();
  // Restore the default non-partitioned status after the Dameng fixture, even when tests are shuffled.
  vi.resetAllMocks();
});

async function mountEditor(existingPrimaryKey?: TableStructureEditorDraft["existingPrimaryKey"]) {
  // The debounced SQL preview also loads constraints. Keep it independent of the action under test.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(api.getColumns).mockResolvedValue(columns);
  vi.mocked(api.listConstraints).mockResolvedValue([pk]);
  const host = document.createElement("div");
  document.body.append(host);
  const draft: TableStructureEditorDraft = {
    activeTab: "columns",
    initialized: true,
    newTableName: "",
    tableComment: "",
    originalTableComment: "",
    columns: createColumnDrafts(columns, "oracle"),
    indexes: [],
    foreignKeys: [],
    triggers: [],
    loadedMetadataFacets: ["columns", "indexes", "comment"],
    existingPrimaryKey,
  };
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "conn", database: "db", schema: "APP", tableName: "ITEMS", draft })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "conn", name: "Local", db_type: "oracle", database: "db" } as ConnectionConfig];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  app.mount(host);
  const drop = () => host.querySelector<HTMLButtonElement>('[data-test="structure-drop-primary-key"]')!;
  await vi.waitFor(() => expect(drop()).toBeTruthy());
  return {
    host,
    drop,
    dispose: () => {
      app.unmount();
      host.remove();
    },
  };
}

it("keeps a pending composite key reorder when returning to the columns tab", async ({ onTestFinished }) => {
  // 主键草稿的 SQL 预览也会读取约束，先单独验证禁用的删除按钮不会发起读取。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const editor = await mountEditor({ name: pk.name, originalColumns: names, columns: [...names].reverse() });
  try {
    expect(editor.drop().disabled).toBe(true);
    editor.drop().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.listConstraints).not.toHaveBeenCalled();

    await vi.runOnlyPendingTimersAsync();
    expect(api.listConstraints).toHaveBeenCalledOnce();
    expect(editor.drop().disabled).toBe(true);
    editor.drop().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.listConstraints).toHaveBeenCalledOnce();
  } finally {
    editor.dispose();
  }
});

it("loads primary key metadata just once when opening a drop from the columns tab", async () => {
  const editor = await mountEditor();
  try {
    expect(editor.drop().disabled).toBe(false);
    editor.drop().click();
    await vi.waitFor(() => expect(editor.host.querySelector('[data-test="existing-primary-key-apply"]')).toBeTruthy());
    expect(api.getTablePartitionStatus).toHaveBeenCalledWith("conn", "db", "APP", "ITEMS");
    expect([...editor.host.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent?.trim() === i18n.global.t("structureEditor.partitions"))).toBe(false);
    expect(api.listConstraints).toHaveBeenCalledOnce();
    expect(api.listIndexes).toHaveBeenCalledOnce();
    expect(api.getColumns).toHaveBeenCalledOnce();
  } finally {
    editor.dispose();
  }
});

it("keeps a column edit made while the primary key metadata is loading", async () => {
  const editor = await mountEditor();
  try {
    let finish!: () => void;
    vi.mocked(api.getColumns).mockImplementationOnce(
      () =>
        new Promise<typeof columns>((resolve) => {
          finish = () => resolve(columns);
        }),
    );
    editor.drop().click();
    await vi.waitFor(() => expect(api.getColumns).toHaveBeenCalledOnce());
    // 虚拟列表的 DOM 顺序会变化，编辑和回读都按草稿中的列位置定位。
    const columnName = (index: number) => editor.host.querySelector<HTMLInputElement>(`[data-column-row-index="${index}"][data-column-row-active="true"] [data-column-name-input]`)!;
    const name = columnName(0);
    expect(name.value).toBe(names[0]);
    expect(name.disabled).toBe(false);
    name.value = "CHANGED";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    finish();
    await vi.waitFor(() => expect(readOracleIndexSnapshot).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(columnName(0).value).toBe("CHANGED"));
    expect(columnName(1).value).toBe(names[1]);
    expect(editor.drop().disabled).toBe(true);
    expect(editor.host.querySelector('[data-test="existing-primary-key-apply"]')).toBeNull();
  } finally {
    editor.dispose();
  }
});

it("renders the Dameng partition hierarchy without PostgreSQL DDL controls", async () => {
  vi.mocked(api.getColumns).mockResolvedValue(columns);
  vi.mocked(api.getTablePartitionStatus).mockResolvedValue({ isPartitionedParent: true, isPartition: false, isForeign: false });
  vi.mocked(api.getTablePartitioning).mockResolvedValue({
    isPartitioned: true,
    isPartition: false,
    strategy: "range",
    keyDefinition: "RANGE (SALE_DATE)",
    keyColumns: ["SALE_DATE"],
    partitions: [
      {
        schema: "APP",
        name: "P2025",
        strategy: "list",
        keyDefinition: "LIST (REGION)",
        boundDefinition: "VALUES LESS THAN (DATETIME'2026-01-01 00:00:00')",
        isLeaf: false,
        rowEstimate: 1200,
        children: [
          { schema: "APP", name: "P2025_EAST", boundDefinition: "VALUES ('EAST')", isLeaf: true, children: [] },
          { schema: "APP", name: "P2025_DEF", bound: { kind: "default" }, boundDefinition: "DEFAULT", isLeaf: true, children: [] },
        ],
      },
      {
        schema: "APP",
        name: "PMAX",
        boundDefinition: "VALUES LESS THAN (MAXVALUE)",
        isLeaf: true,
        rowEstimate: 0,
        children: [],
      },
    ],
  });

  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "dm", database: "APP", schema: "APP", tableName: "SALES", initialTab: "partitions", initialTabRequestId: 1 })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "dm", name: "Local", db_type: "dameng", database: "APP" } as ConnectionConfig];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const { t } = i18n.global;
  try {
    app.mount(host);
    await vi.waitFor(() => expect(host.textContent).toContain("P2025_EAST"));
    expect(api.getTablePartitioning).toHaveBeenCalledWith("dm", "APP", "APP", "SALES");
    expect([...host.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent?.trim() === t("structureEditor.partitions"))).toBe(true);
    for (const text of ["RANGE (SALE_DATE)", "P2025", "P2025_EAST", "P2025_DEF", "PMAX", t("structureEditor.partitionChildCount", { count: 2 })]) {
      expect(host.textContent).toContain(text);
    }
    for (const key of ["partitionAdd", "partitionAttach", "partitionDetach", "partitionDrop"]) {
      const label = t("structureEditor." + key);
      expect([...host.querySelectorAll("button")].some((button) => button.title === label || button.textContent?.trim() === label)).toBe(false);
    }
  } finally {
    app.unmount();
    host.remove();
  }
});
