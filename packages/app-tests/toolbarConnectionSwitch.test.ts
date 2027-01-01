import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import ts from "typescript";
import { beforeEach, expect, test, vi } from "vitest";
import { useDatabaseOptions } from "@/composables/useDatabaseOptions";
import * as api from "@/lib/backend/api";
import { resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { publishResultGeneration } from "@/lib/query/results/resultViewState";
import { schemaAfterConnectionSwitch } from "@/lib/schema/connectionSchemaInitialization";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listDatabases: vi.fn(),
  listSchemas: vi.fn(),
  closeClientConnectionSession: vi.fn(async () => undefined),
}));

// Exercise the toolbar entry point with the actual target guard, query store
// and namespace loader. The backend promises control when metadata arrives.
const appSource = readFileSync(new URL("../../apps/desktop/src/App.vue", import.meta.url), "utf8");
const source = appSource.slice(appSource.indexOf("async function changeActiveConnection("), appSource.indexOf("function changeActiveDatabase("));
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

function setupSwitch(dbType: ConnectionConfig["db_type"] = "mysql", database?: string) {
  const queryStore = useQueryStore();
  const connectionStore = useConnectionStore();
  connectionStore.connections = [{ id: "source", name: "Source", db_type: "mysql" } as ConnectionConfig, { id: "target", name: "Target", db_type: dbType, database } as ConnectionConfig];
  vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined);
  const findTab = (id: string) => queryStore.tabs.find((tab) => tab.id === id);
  const tabId = queryStore.createTab("source", "reports", "temporary.sql", "query");
  const tab = findTab(tabId)!;
  const toast = vi.fn();
  const switchConnection = new Function(
    "resolveToolbarTab",
    "connectionStore",
    "resolveDefaultDatabase",
    "queryStore",
    "getDatabaseOptions",
    "rememberExternalSqlFileTarget",
    "schemaAfterConnectionSwitch",
    "connectionRequiredTabId",
    "api",
    "toast",
    "t",
    "connectFailureMessage",
    js + "\nreturn changeActiveConnection;",
  )(
    findTab,
    connectionStore,
    resolveDefaultDatabase,
    queryStore,
    useDatabaseOptions({ activate: false }).getDatabaseOptions,
    vi.fn(),
    schemaAfterConnectionSwitch,
    { value: null },
    api,
    toast,
    (key: string) => key,
    (error: Error) => error.message,
  ) as (id: string, targetId: string) => Promise<void>;

  return { tab, queryStore, toast, switchConnection: () => switchConnection(tabId, "target") };
}

function delayDatabases() {
  let release!: () => void;
  vi.mocked(api.listDatabases).mockReturnValueOnce(
    new Promise((resolve) => {
      release = () => resolve([{ name: "archive" }, { name: "reports" }]);
    }),
  );
  return release;
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  vi.mocked(api.closeClientConnectionSession).mockResolvedValue(undefined);
  vi.mocked(api.listDatabases).mockResolvedValue([{ name: "archive" }, { name: "reports" }]);
  vi.mocked(api.listSchemas).mockResolvedValue(["reports", "APP_OWNER"]);
});

test("keeps the previous database if it exists on a target with no configured default", async () => {
  const { tab, switchConnection } = setupSwitch();
  await switchConnection();
  expect(tab.connectionId).toBe("target");
  expect(tab.database).toBe("reports");
});

test.each(["dameng", "oracle"] as const)("does not treat a matching %s schema as the database", async (engine) => {
  const { tab, switchConnection } = setupSwitch(engine);
  await switchConnection();
  expect(tab.connectionId).toBe("target");
  expect(tab.database).toBe("");
  expect(tab.schema).toBe(engine === "oracle" ? "reports" : undefined);
  expect(api.listDatabases).not.toHaveBeenCalled();
});

test("a failed database list keeps the configured target database", async () => {
  const { tab, switchConnection, toast } = setupSwitch("mysql", "configured");
  vi.mocked(api.listDatabases).mockRejectedValueOnce(new Error("temporary metadata failure"));
  await switchConnection();
  expect(tab.database).toBe("configured");
  expect(toast).not.toHaveBeenCalled();
});

test.each(["running query", "completed query", "running explain", "completed explain"] as const)("does not retarget a %s when the database list arrives late", async (phase) => {
  const { tab, queryStore, switchConnection } = setupSwitch();
  const release = delayDatabases();
  const switching = switchConnection();
  await vi.waitFor(() => expect(api.listDatabases).toHaveBeenCalledWith("target"));
  expect(tab.database).toBe("");

  if (phase === "running query") queryStore.setExecuting(tab.id, true);
  if (phase === "completed query") {
    tab.result = { columns: ["value"], rows: [["temporary result"]], affected_rows: 0, execution_time_ms: 1 };
    publishResultGeneration(tab, "execute");
  }
  if (phase === "running explain") tab.isExplaining = true;
  if (phase === "completed explain") tab.lastExplainedSql = "SELECT 1";
  const result = tab.result;
  const generation = tab.resultViewGeneration;

  release();
  await switching;
  expect(tab.database).toBe("");
  expect(tab.result).toBe(result);
  expect(tab.resultViewGeneration).toBe(generation);
  if (phase === "running explain") expect(tab.isExplaining).toBe(true);
  if (phase === "completed explain") expect(tab.lastExplainedSql).toBe("SELECT 1");
});

test("does not change the schema after the initial Oracle target has been used", async () => {
  const { tab, queryStore, switchConnection } = setupSwitch("oracle");
  let release!: (schemas: string[]) => void;
  vi.mocked(api.listSchemas).mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const switching = switchConnection();
  // Explicit session-schema metadata follows the database choice.
  await vi.waitFor(() => expect(api.listSchemas).toHaveBeenCalledWith("target", expect.any(String)));
  queryStore.setExecuting(tab.id, true);
  release(["APP_OWNER"]);
  await switching;
  expect(tab.schema).toBeUndefined();
  expect(tab.isExecuting).toBe(true);
});
