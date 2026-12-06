// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  documentFindDocuments: vi.fn(),
  documentCountDocuments: vi.fn(),
  cancelQuery: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  getConfig: vi.fn(),
  documentInsertDocument: vi.fn(),
  documentUpdateDocument: vi.fn(),
  documentDeleteDocument: vi.fn(),
  documentSaveMeilisearchBatch: vi.fn(),
}));

const dataGrid = vi.hoisted(() => ({
  rows: [] as unknown[],
  columns: [] as string[],
  showCancel: undefined as boolean | undefined,
  cancelDisabled: undefined as boolean | undefined,
  cancel: undefined as (() => void) | undefined,
}));

const settings = vi.hoisted(() => ({
  editorSettings: {
    pageSize: 2,
    tableOpenPageSize: 1000,
    infiniteScroll: false,
    mongoViewMode: "table" as "document" | "table",
    columnWidthDensity: "standard" as "compact" | "standard" | "comfortable",
    dataGridRenderMode: "canvas" as "canvas" | "dom",
    tableFontFamily: "system-ui",
    tableFontSize: 12,
    numericColumnRightAlign: true,
    confirmDangerousSqlExecution: true,
    exportBatchSize: 2,
    exportRowLimitEnabled: false,
    exportRowLimit: 100_000,
  },
  updateEditorSettings: vi.fn(),
}));

vi.mock("vue-i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-i18n")>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/backend/api", () => ({
  getColumns: vi.fn(),
  documentFindDocuments: backend.documentFindDocuments,
  documentCountDocuments: backend.documentCountDocuments,
  dynamodbDescribeTable: vi.fn(),
  cancelQuery: backend.cancelQuery,
  closeQuerySession: backend.closeQuerySession,
  documentInsertDocument: backend.documentInsertDocument,
  documentUpdateDocument: backend.documentUpdateDocument,
  documentDeleteDocument: backend.documentDeleteDocument,
  documentSaveMeilisearchBatch: backend.documentSaveMeilisearchBatch,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ ensureConnected: backend.ensureConnected, getConfig: backend.getConfig, connectionStateRevision: () => 0 }),
}));

vi.mock("@/stores/settingsStore", () => ({
  TABLE_FONT_SIZE_MIN: 8,
  TABLE_FONT_SIZE_MAX: 16,
  useSettingsStore: () => settings,
}));

vi.mock("@/components/grid/DataGrid.vue", () => ({
  default: defineComponent({
    name: "DataGridStub",
    inheritAttrs: false,
    props: {
      result: { type: Object, required: true },
      customSaveHandler: { type: Object, required: false },
      pageOffset: { type: Number, required: false },
      pageLimit: { type: Number, required: false },
      pageSizePreference: { type: String, required: false },
      showCancel: { type: Boolean, required: false },
      cancelDisabled: { type: Boolean, required: false },
    },
    emits: ["cancel"],
    setup(props, { expose, emit }) {
      dataGrid.cancel = () => emit("cancel");
      expose({
        visibleColumnCount: 2,
        displayableColumnCount: 2,
        hiddenColumnCount: 0,
        orderedColumnLayoutOptions: [],
        filteredColumnLayoutOptions: () => [],
        toggleColumnVisibility: vi.fn(),
        showAllColumns: vi.fn(),
        invertColumnVisibility: vi.fn(),
        hasCustomColumnOrder: false,
        moveDisplayableColumn: vi.fn(),
        resetColumnOrder: vi.fn(),
        nullColumnsHidden: false,
        canToggleAllNullColumns: false,
        allNullColumnCount: 0,
        toggleAllNullColumns: vi.fn(),
        multiRowTranspose: false,
        setMultiRowTranspose: vi.fn(),
        resetInfiniteScrollState: vi.fn(),
      });
      return () => {
        const result = props.result as { rows: unknown[]; columns?: string[] };
        dataGrid.rows = result.rows;
        dataGrid.columns = result.columns ?? [];
        dataGrid.showCancel = props.showCancel;
        dataGrid.cancelDisabled = props.cancelDisabled;
        return h("div", { "data-testid": "data-grid" });
      };
    },
  }),
}));

vi.mock("@/components/redis/RedisJsonEditor.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { modelValue: { type: String, required: true } },
      setup(props) {
        return () => h("div", {}, props.modelValue);
      },
    }),
  };
});

vi.mock("@/components/ui/popover", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = (name: string) =>
    defineComponent({
      name,
      setup(_, { slots }) {
        return () => h("div", slots.default?.());
      },
    });
  return { Popover: passthrough("PopoverStub"), PopoverTrigger: passthrough("PopoverTriggerStub"), PopoverContent: passthrough("PopoverContentStub") };
});

vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = (name: string) =>
    defineComponent({
      name,
      setup(_, { slots }) {
        return () => h("div", slots.default?.());
      },
    });
  return { Select: passthrough("SelectStub"), SelectContent: passthrough("SelectContentStub"), SelectItem: passthrough("SelectItemStub"), SelectTrigger: passthrough("SelectTriggerStub"), SelectValue: passthrough("SelectValueStub") };
});

import DocumentBrowser from "@/components/document/DocumentBrowser.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushUi() {
  for (let index = 0; index < 6; index++) {
    await Promise.resolve();
    await nextTick();
  }
}

function documentResult(start: number, count: number, total = 5000) {
  return {
    documents: Array.from({ length: count }, (_, index) => {
      const id = start + index;
      return { _id: String(id), name: `row_${id}` };
    }),
    total,
    total_is_exact: true,
  };
}

async function mountBrowser() {
  app = createApp(DocumentBrowser, {
    connectionId: "mongo-1",
    database: "test",
    collection: "docs",
    databaseType: "mongodb",
  });
  app.mount(root!);
  await flushUi();
}

beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  });
  backend.documentFindDocuments.mockReset();
  backend.documentCountDocuments.mockReset().mockResolvedValue(5000);
  backend.cancelQuery.mockReset();
  backend.closeQuerySession.mockReset().mockResolvedValue(undefined);
  backend.ensureConnected.mockReset().mockResolvedValue(undefined);
  backend.documentInsertDocument.mockReset();
  backend.documentUpdateDocument.mockReset();
  backend.documentDeleteDocument.mockReset();
  backend.documentSaveMeilisearchBatch.mockReset();
  backend.getConfig.mockReturnValue({ id: "mongo-1", name: "Mongo", db_type: "mongodb" });
  dataGrid.rows = [];
  dataGrid.columns = [];
  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  app?.unmount();
  root?.remove();
  app = null;
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("DocumentBrowser MongoDB page fetch (issue #16206)", () => {
  it("splits a 1000-row page into 200-document requests", async () => {
    backend.documentFindDocuments.mockImplementation((_c: string, _db: string, _col: string, skip: number, limit: number) => Promise.resolve(documentResult(skip, limit)));

    await mountBrowser();
    await vi.waitFor(() => expect(dataGrid.rows).toHaveLength(1000));

    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(5);
    expect(backend.documentFindDocuments.mock.calls.map((call) => ({ skip: call[3], limit: call[4] }))).toEqual([
      { skip: 0, limit: 200 },
      { skip: 200, limit: 200 },
      { skip: 400, limit: 200 },
      { skip: 600, limit: 200 },
      { skip: 800, limit: 200 },
    ]);
  });

  it("commits the first chunk before the rest of the page arrives", async () => {
    const pending: Array<(value: unknown) => void> = [];
    backend.documentFindDocuments.mockImplementation((_c: string, _db: string, _col: string, skip: number, limit: number) => {
      if (skip === 0) return Promise.resolve(documentResult(0, limit));
      return new Promise((resolve) => pending.push(resolve));
    });

    await mountBrowser();
    await vi.waitFor(() => expect(dataGrid.rows).toHaveLength(200));
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
    expect(dataGrid.columns).toContain("name");
  });

  it("lets the grid stop the rest of a page once its first chunk is shown", async () => {
    backend.documentFindDocuments.mockImplementation((_c: string, _db: string, _col: string, skip: number, limit: number) => {
      if (skip === 0) return Promise.resolve(documentResult(0, limit));
      return new Promise(() => undefined);
    });
    backend.cancelQuery.mockResolvedValue(undefined);

    await mountBrowser();
    await vi.waitFor(() => expect(dataGrid.rows).toHaveLength(200));
    expect(dataGrid.showCancel).toBe(true);
    expect(dataGrid.cancelDisabled).toBe(false);

    const inFlightChunkId = backend.documentFindDocuments.mock.calls[1][9];
    dataGrid.cancel?.();
    await vi.waitFor(() => expect(backend.cancelQuery).toHaveBeenCalledWith(inFlightChunkId));
    await flushUi();
    expect(dataGrid.rows).toHaveLength(200);
    expect(dataGrid.cancelDisabled).toBe(true);
  });

  it("keeps loaded rows and shows the failure in the table view when a later chunk fails", async () => {
    backend.documentFindDocuments.mockImplementation((_c: string, _db: string, _col: string, skip: number, limit: number) => {
      if (skip === 0) return Promise.resolve(documentResult(0, limit));
      return Promise.reject(new Error("MongoDB operation timed out"));
    });

    await mountBrowser();
    await vi.waitFor(() => expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2));
    await flushUi();
    await vi.waitFor(() => expect(document.body.textContent ?? "").toContain("MongoDB operation timed out"));

    expect(dataGrid.rows).toHaveLength(200);
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
  });
});
