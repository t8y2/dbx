import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useTransactionChoiceStore } from "@/stores/transactionChoiceStore";
import type { QueryResult, SavedSqlFile } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  executeMulti: vi.fn(),
  executeQuery: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  loadSavedSqlLibrary: vi.fn(),
  loadSavedSqlFile: vi.fn(),
  saveSavedSqlFile: vi.fn(),
}));

const timestamp = "2026-09-01T00:00:00.000Z";
const savedFile: SavedSqlFile = {
  id: "saved-1",
  connectionId: "source",
  database: "sales",
  catalog: "hive",
  schema: "reporting",
  name: "report.sql",
  sql: "SELECT persisted;",
  sqlLoaded: true,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const changedFile = { ...savedFile, connectionId: "target", database: "analytics", catalog: "new_catalog", schema: "APP" };

async function openSavedSqlWithTransaction() {
  const store = useQueryStore();
  useConnectionStore().connections.push({ id: "source", name: "Source", db_type: "oracle", host: "localhost", port: 1521, database: "sales", username: "reporting", password: "" });
  const id = store.openSavedSql(savedFile);
  store.setAutoCommit(id, false);
  await store.ensureManualTransactionSession(id, savedFile.database, savedFile.schema, savedFile.catalog);
  store.markManualTransactionDirty(id);
  return { store, tab: store.tabs.find((tab) => tab.id === id)! };
}

function expectTarget(tab: Pick<SavedSqlFile, "connectionId" | "database" | "catalog" | "schema">, file: SavedSqlFile) {
  expect(tab).toMatchObject({ connectionId: file.connectionId, database: file.database, catalog: file.catalog, schema: file.schema });
}

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
}

describe("queryStore saved SQL target synchronization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    vi.mocked(api.beginManualTransaction).mockResolvedValue("txn-original");
    vi.mocked(api.commitManualTransaction).mockResolvedValue(undefined);
    vi.mocked(api.rollbackManualTransaction).mockResolvedValue(undefined);
    vi.mocked(api.closeClientConnectionSession).mockResolvedValue(undefined);
  });

  it("retargets every matching tab while preserving unsaved editor state", async () => {
    const store = useQueryStore();
    const firstId = store.openSavedSql(savedFile);
    const secondId = store.createTab("source", "sales", "second", "query", "reporting", "SELECT second;", "hive", { forceNew: true });
    store.linkSavedSql(secondId, savedFile.id);
    store.updateSql(firstId, "SELECT unsaved first;");
    store.updateSql(secondId, "SELECT unsaved second;");

    const first = store.tabs.find((tab) => tab.id === firstId)!;
    const second = store.tabs.find((tab) => tab.id === secondId)!;
    first.editorSelection = { anchor: 8, head: 8 };
    first.editorViewport = { scrollTop: 120, scrollLeft: 8 };

    const target = { ...changedFile, catalog: undefined, schema: undefined };
    await expect(
      store.saveAndSyncSavedSqlExecutionTarget(
        savedFile.id,
        target,
        () => true,
        async () => target,
      ),
    ).resolves.toEqual({ saved: target, syncError: undefined });

    expect(first).toMatchObject({ connectionId: "target", database: "analytics", sql: "SELECT unsaved first;", originalSql: savedFile.sql, editorSelection: { anchor: 8, head: 8 }, editorViewport: { scrollTop: 120, scrollLeft: 8 } });
    expect(second).toMatchObject({ connectionId: "target", database: "analytics", sql: "SELECT unsaved second;", originalSql: "SELECT second;" });
    expect(first.catalog).toBeUndefined();
    expect(first.schema).toBeUndefined();
    expect(store.tabs.find((tab) => tab.id === firstId)).toBe(first);
    expect(store.tabs.find((tab) => tab.id === secondId)).toBe(second);
    expect(store.isTabDirty(first)).toBe(true);
    expect(store.isTabDirty(second)).toBe(true);
    expect(api.executeMulti).not.toHaveBeenCalled();
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  it("saves a file with no linked tabs and leaves other tabs alone", async () => {
    const store = useQueryStore();
    const tabId = store.openSavedSql(savedFile);
    const unrelated = { ...changedFile, id: "other-file" };

    await expect(
      store.saveAndSyncSavedSqlExecutionTarget(
        unrelated.id,
        unrelated,
        () => true,
        async () => unrelated,
      ),
    ).resolves.toEqual({ saved: unrelated, syncError: undefined });
    expectTarget(
      store.tabs.find((tab) => tab.id === tabId)!,
      savedFile,
    );
  });

  it("settles the original transaction before saving or changing any target field", async () => {
    const { store, tab } = await openSavedSqlWithTransaction();
    const save = vi.fn(async () => {
      expect(api.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-original");
      expect(tab.txnSessionId).toBeUndefined();
      expectTarget(tab, savedFile);
      expect(store.updateDatabase(tab.id, "too-early")).toBe(false);
      return changedFile;
    });
    const pending = store.saveAndSyncSavedSqlExecutionTarget(savedFile.id, changedFile, () => true, save);

    expect(useTransactionChoiceStore().pending?.transactionId).toBe("txn-original");
    expect(save).not.toHaveBeenCalled();
    expectTarget(tab, savedFile);
    useTransactionChoiceStore().choose("commit");

    await expect(pending).resolves.toEqual({ saved: changedFile, syncError: undefined });
    expect(save).toHaveBeenCalledOnce();
    expectTarget(tab, changedFile);
    expect(useTransactionChoiceStore().pending).toBeUndefined();
  });

  it("keeps the old target and never writes when settlement is cancelled", async () => {
    const { store, tab } = await openSavedSqlWithTransaction();
    const save = vi.fn(async () => changedFile);
    const result = expect(store.saveAndSyncSavedSqlExecutionTarget(savedFile.id, changedFile, () => true, save)).rejects.toThrow();
    useTransactionChoiceStore().choose("cancel");

    await result;
    expect(save).not.toHaveBeenCalled();
    expect(api.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(tab.txnSessionId).toBe("txn-original");
    expectTarget(tab, savedFile);
  });

  it("leaves the tab on its original target when metadata persistence fails", async () => {
    const store = useQueryStore();
    const id = store.openSavedSql(savedFile);
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    const error = new Error("disk full");

    await expect(
      store.saveAndSyncSavedSqlExecutionTarget(
        savedFile.id,
        changedFile,
        () => true,
        async () => {
          throw error;
        },
      ),
    ).rejects.toBe(error);

    expectTarget(tab, savedFile);
    expect(store.updateSchema(tab.id, "free to change", { persistSavedSqlTarget: false })).toBe(true);
  });

  it("does not overwrite a tab that was relinked while the write was pending", async () => {
    const store = useQueryStore();
    const id = store.openSavedSql(savedFile);
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    let completeSave!: (file: SavedSqlFile) => void;
    const receipt = new Promise<SavedSqlFile>((resolve) => {
      completeSave = resolve;
    });
    const result = store.saveAndSyncSavedSqlExecutionTarget(
      savedFile.id,
      changedFile,
      () => true,
      () => receipt,
    );
    store.linkSavedSql(id, "replacement-file");
    completeSave(changedFile);

    await expect(result).resolves.toEqual({ saved: changedFile, syncError: undefined });
    expect(tab.savedSqlId).toBe("replacement-file");
    expectTarget(tab, savedFile);
  });

  it("marks an overlapping target change on a still-linked tab as a synchronization failure", async () => {
    const store = useQueryStore();
    const id = store.openSavedSql(savedFile);
    const tab = store.tabs.find((candidate) => candidate.id === id)!;
    const receipt = Promise.withResolvers<SavedSqlFile>();
    const result = store.saveAndSyncSavedSqlExecutionTarget(
      savedFile.id,
      changedFile,
      () => true,
      () => receipt.promise,
    );
    tab.database = "newer-target";
    receipt.resolve(changedFile);

    expect(await result).toEqual({ saved: changedFile, syncError: expect.any(Error) });
    expect(tab.savedSqlId).toBe(savedFile.id);
    expect(tab.database).toBe("newer-target");
  });

  it("declines to save while a regular MySQL USE statement is in flight", async () => {
    const store = useQueryStore();
    useConnectionStore().connections.push({ id: "source", name: "Source", db_type: "mysql", host: "localhost", port: 3306, database: "sales", username: "", password: "" });
    useSettingsStore().editorSettings.keepExplicitTransactionInAutoCommit = false;
    vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ sql }) => ({ sqlToExecute: sql, useAgentResultSession: false }));
    const receipt = Promise.withResolvers<QueryResult[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(receipt.promise);
    const id = store.openSavedSql({ ...savedFile, catalog: undefined, schema: undefined });
    const running = store.executeTabSql(id, "USE another_database;", { skipEnsureConnected: true });
    await vi.waitFor(() => expect(api.executeMulti).toHaveBeenCalledOnce());
    const save = vi.fn(async () => changedFile);

    await expect(store.saveAndSyncSavedSqlExecutionTarget(savedFile.id, changedFile, () => true, save)).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    expect(useTransactionChoiceStore().pending).toBeUndefined();

    receipt.resolve([{ columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }]);
    await running;
    expect(store.tabs.find((tab) => tab.id === id)?.database).toBe("another_database");
  });

  it("opens with the persisted target when a cold content read overlaps the write", async () => {
    const library = useSavedSqlStore();
    const store = useQueryStore();
    useConnectionStore().connections.push({ id: "target", name: "Target", db_type: "mysql", host: "localhost", port: 3306, database: "analytics", username: "", password: "" });
    vi.mocked(api.loadSavedSqlLibrary).mockResolvedValue({ folders: [], files: [{ ...savedFile, sql: "", sqlLoaded: false }] });
    const load = Promise.withResolvers<SavedSqlFile>();
    const write = Promise.withResolvers<SavedSqlFile>();
    vi.mocked(api.loadSavedSqlFile).mockReturnValueOnce(load.promise);
    vi.mocked(api.saveSavedSqlFile).mockReturnValueOnce(write.promise);
    await library.initFromStorage();

    const opened = vi.fn((file: SavedSqlFile) => store.openSavedSql(file, { targetMode: "saved" }));
    const opening = library.ensureFileContent(savedFile.id).then((file) => opened(file!));
    await vi.waitFor(() => expect(api.loadSavedSqlFile).toHaveBeenCalledExactlyOnceWith(savedFile.id));
    const saving = library.updateFilesExecutionTarget([savedFile.id], { connectionId: "target", database: "analytics" });
    await vi.waitFor(() => expect(api.saveSavedSqlFile).toHaveBeenCalledOnce());
    const candidate = vi.mocked(api.saveSavedSqlFile).mock.calls[0]![0];

    load.resolve(savedFile);
    await vi.waitFor(() => expect(library.getFile(savedFile.id)).toMatchObject({ connectionId: candidate.connectionId, database: candidate.database, sql: savedFile.sql, sqlLoaded: true }));
    expect(opened).not.toHaveBeenCalled();
    write.resolve(candidate);

    const tabId = await opening;
    expect((await saving).succeeded).toEqual([expect.objectContaining({ id: savedFile.id, connectionId: candidate.connectionId, database: candidate.database })]);
    expectTarget(
      store.tabs.find((tab) => tab.id === tabId)!,
      candidate,
    );
    expect(store.tabs.find((tab) => tab.id === tabId)?.sql).toBe(savedFile.sql);
  });

  it("registers a ready file's tab before saving can snapshot the linked tabs", async () => {
    const library = useSavedSqlStore();
    const store = useQueryStore();
    vi.mocked(api.loadSavedSqlLibrary).mockResolvedValue({ folders: [], files: [savedFile] });
    const write = Promise.withResolvers<SavedSqlFile>();
    vi.mocked(api.saveSavedSqlFile).mockReturnValueOnce(write.promise);
    await library.initFromStorage();

    const opening = library.ensureFileContent(savedFile.id, (file) => {
      store.openSavedSql(file, { targetMode: "saved" });
    });
    // This runs after the queue check but before a caller awaiting opening can resume.
    const saving = Promise.resolve().then(() =>
      store.saveAndSyncSavedSqlExecutionTarget(
        savedFile.id,
        changedFile,
        () => true,
        () => library.updateFileExecutionTarget(savedFile.id, changedFile, { metadataOnly: true }),
      ),
    );

    await opening;
    const [tab] = store.tabs;
    expectTarget(tab!, savedFile);
    expect(store.updateDatabase(tab!.id, "must-wait-for-save")).toBe(false);
    write.resolve(changedFile);
    await expect(saving).resolves.toEqual({ saved: changedFile, syncError: undefined });
    expectTarget(tab!, changedFile);
  });

  it("settles once and switches the full target when reopening a saved file", async () => {
    const { store, tab } = await openSavedSqlWithTransaction();
    expect(store.openSavedSql(changedFile, { targetMode: "saved" })).toBe(tab.id);
    expect(useTransactionChoiceStore().pending?.transactionId).toBe("txn-original");
    expectTarget(tab, savedFile);
    useTransactionChoiceStore().choose("rollback");

    await vi.waitFor(() => expectTarget(tab, changedFile));
    expect(store.tabs).toHaveLength(1);
    expect(api.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-original");
  });
});
