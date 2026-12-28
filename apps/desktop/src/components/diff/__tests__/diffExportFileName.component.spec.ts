// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { createApp, h, type Component } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { emptyDataCompareSyncPlan, type DataCompareSession } from "@/composables/useDataCompareSession";
import { createDataCompareSelection } from "@/lib/dataGrid/dataCompareSelection";
import DataCompareDialog from "../DataCompareDialog.vue";
import SchemaDiffDeployStep from "../SchemaDiffDeployStep.vue";

const { save, exportQueryResultsXlsx, getDataCompareSession } = vi.hoisted(() => ({
  save: vi.fn(),
  exportQueryResultsXlsx: vi.fn(),
  getDataCompareSession: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<object>()), exportQueryResultsXlsx }));
vi.mock("@/composables/useDataCompareSession", async (importOriginal) => ({ ...(await importOriginal<object>()), getDataCompareSession }));

// The suite runs in Asia/Shanghai, where this instant is already 02:47 on the next day.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T18:47:09Z") }));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function clickExport(component: Component, props: Record<string, unknown>, label: string) {
  const root = document.body.appendChild(document.createElement("div"));
  const app = createApp({ render: () => h(component, props) });
  const pinia = createPinia();
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    disposePinia(pinia);
    setActivePinia(undefined);
    root.remove();
  });
  const button = await vi.waitFor(() => {
    const el = Array.from(document.querySelectorAll("button")).find((candidate) => candidate.textContent?.trim() === label);
    expect(el).toBeTruthy();
    return el!;
  });
  button.click();
}

it("suggests a schema deploy script name in local time", async () => {
  await clickExport(SchemaDiffDeployStep, { deploySql: "SELECT 1;", selectedObjects: [], targetConnectionId: "c1", targetDatabase: "app", targetSchema: "public", executing: false }, en.diff.exportSql);
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "app_deploy_2026-12-28T02-47-09.sql" })));
});

it("dates the exported data differences with the local day", async () => {
  const session = {
    id: "s1",
    version: 1,
    status: "completed",
    progress: null,
    error: null,
    startedAt: 0,
    syncPlan: emptyDataCompareSyncPlan(),
    config: {
      sourceConnectionId: "",
      sourceDatabase: "",
      sourceSchema: "",
      sourceDatabases: [],
      sourceSchemas: [],
      sourceTables: [],
      selectedSourceTables: [],
      targetConnectionId: "",
      targetDatabase: "",
      targetSchema: "",
      targetDatabases: [],
      targetSchemas: [],
      targetTables: [],
      targetTable: "",
      keyColumnsByTable: {},
      label: "items",
    },
    batchResults: [
      {
        sourceTable: "items",
        targetTable: "items",
        keyColumns: ["id"],
        columns: ["id"],
        columnInfo: [],
        status: "different",
        added: 1,
        removed: 0,
        modified: 0,
        ignoredOnlyCount: 0,
        sourceRowCount: 1,
        targetRowCount: 0,
        sourceTruncated: false,
        targetTruncated: false,
        rowBudget: 100,
        syncEligible: false,
        diff: { added: [{ key: "1", keyValues: { id: 1 }, values: { id: 1 } }], removed: [], modified: [] },
        selection: { added: createDataCompareSelection(false), removed: createDataCompareSelection(false), modified: createDataCompareSelection(false) },
        expanded: false,
        showAll: { added: false, removed: false, modified: false },
      },
    ],
  } satisfies DataCompareSession;
  getDataCompareSession.mockImplementation((id: string) => (id === session.id ? session : undefined));
  await clickExport(DataCompareDialog, { open: true, sessionId: "s1" }, en.dataCompare.exportDiff);
  await vi.waitFor(() => expect(exportQueryResultsXlsx).toHaveBeenCalledWith("data-compare-diffs-2026-12-28.xlsx", expect.anything(), false, undefined));
});
