import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, test, vi } from "vitest";
import type { SavedSqlFile, SavedSqlFolder, SavedSqlLibrary } from "../../apps/desktop/src/types/database.ts";
import { useSavedSqlStore } from "../../apps/desktop/src/stores/savedSqlStore.ts";
import { useQueryStore } from "../../apps/desktop/src/stores/queryStore.ts";
import { buildReplayableObjectSourceSql, objectSourceExportFileName, resolveObjectSourceTabTarget } from "../../apps/desktop/src/lib/table/objectSourceExport.ts";
import { splitSqlStatementRanges } from "../../apps/desktop/src/lib/sql/sqlStatementRanges.ts";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastMock }) }));

const apiMock = vi.hoisted(() => ({
  loadSavedSqlLibrary: vi.fn<() => Promise<SavedSqlLibrary>>(),
  loadSavedSqlFile: vi.fn<(id: string) => Promise<SavedSqlFile | null>>(),
  saveSavedSqlFolder: vi.fn<(folder: SavedSqlFolder) => Promise<SavedSqlFolder>>(),
  saveSavedSqlFile: vi.fn<(file: SavedSqlFile) => Promise<SavedSqlFile>>(),
  syncSavedSqlDirectory: vi.fn<() => Promise<void>>(),
  saveOpenTabsState: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/lib/backend/api", () => apiMock);

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  setActivePinia(createPinia());
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [] });
  apiMock.loadSavedSqlFile.mockResolvedValue(null);
  apiMock.saveSavedSqlFolder.mockImplementation(async (folder) => folder);
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
  apiMock.syncSavedSqlDirectory.mockResolvedValue();
  apiMock.saveOpenTabsState.mockResolvedValue();
  vi.clearAllMocks();
});

test("saving a Dameng PACKAGE_BODY snapshot to SQL Library keeps replayable DDL, <name>.body.sql, and untouched tab identity (#16586)", async () => {
  const queryStore = useQueryStore();
  const savedSqlStore = useSavedSqlStore();
  await savedSqlStore.initFromStorage();

  const folder = await savedSqlStore.createFolder("dm-ro", "Packages");
  const original = 'CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS\n  PROCEDURE submit_order IS BEGIN NULL; END;\nEND "PKG_ORDER";';
  const edited = original.replace("NULL;", "DBMS_OUTPUT.PUT_LINE('ok');");
  const tabId = queryStore.openObjectSourceTab({
    connectionId: "dm-ro",
    database: "DAMENG",
    schema: "APP",
    title: "Source - PKG_ORDER",
    sql: original,
    objectSource: { schema: "APP", name: "PKG_ORDER", objectType: "PACKAGE_BODY" },
  });
  queryStore.updateSql(tabId, edited);

  const tab = queryStore.tabs.find((candidate) => candidate.id === tabId)!;
  const target = resolveObjectSourceTabTarget(tab);
  assert.ok(target);
  assert.equal(target.objectType, "PACKAGE_BODY");

  const fileName = objectSourceExportFileName(target.name, target.objectType);
  assert.equal(fileName, "PKG_ORDER.body.sql");

  const replayableSql = buildReplayableObjectSourceSql({
    databaseType: "dameng",
    objectType: target.objectType,
    schema: target.schema,
    name: target.name,
    source: tab.sql,
  });
  assert.equal(replayableSql, `${edited}\n/`);

  const saved = await savedSqlStore.saveFile({
    connectionId: tab.connectionId,
    folderId: folder.id,
    name: fileName,
    database: tab.database,
    schema: tab.schema,
    sql: replayableSql,
  });

  assert.equal(saved.name, "PKG_ORDER.body.sql");
  assert.equal(saved.folderId, folder.id);
  assert.equal(saved.sql, `${edited}\n/`);
  // Saving a snapshot to the library must not hijack the object source tab or mark DB edits clean.
  assert.equal(tab.savedSqlId, undefined);
  assert.equal(tab.externalSqlPath, undefined);
  assert.equal(queryStore.isTabDirty(tab), true);
});

test("replaying and re-exporting saved PostgreSQL CRLF views and Oracle multi-procedure scripts preserves exact bytes and slash boundaries", async () => {
  const pgView = "CREATE OR REPLACE VIEW public.v_crlf AS\nSELECT 'line one\r\nline two' AS note";
  const exportedPg = buildReplayableObjectSourceSql({
    databaseType: "postgres",
    objectType: "VIEW",
    schema: "public",
    name: "v_crlf",
    source: pgView,
  });
  assert.equal(exportedPg, `${pgView};`);
  assert.ok(exportedPg.includes("'line one\r\nline two'"));
  assert.equal(buildReplayableObjectSourceSql({ databaseType: "postgres", objectType: "VIEW", schema: "public", name: "v_crlf", source: exportedPg }), exportedPg);

  const oracleTwoProcs = ["CREATE OR REPLACE PROCEDURE p1 AS", "BEGIN", "  NULL;", "END;", "/", "-- second procedure comment", "CREATE OR REPLACE PROCEDURE p2 AS", "BEGIN", "  NULL;", "END;", "/"].join("\n");
  const exportedOracle = buildReplayableObjectSourceSql({
    databaseType: "oracle",
    objectType: "PROCEDURE",
    schema: "APP",
    name: "P1",
    source: oracleTwoProcs,
  });
  assert.equal(exportedOracle, oracleTwoProcs);
  assert.equal(exportedOracle.split("\n").filter((line) => line.trim() === "/").length, 2);
  assert.equal(splitSqlStatementRanges(exportedOracle, "oracle").length, 2);
  assert.equal(buildReplayableObjectSourceSql({ databaseType: "oracle", objectType: "PROCEDURE", schema: "APP", name: "P1", source: exportedOracle }), exportedOracle);
});
