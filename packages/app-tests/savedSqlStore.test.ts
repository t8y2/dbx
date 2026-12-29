import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, test, vi } from "vitest";
import type { ConnectionConfig, SavedSqlFile, SavedSqlFolder, SavedSqlLibrary, SavedSqlTargetUpdate } from "../../apps/desktop/src/types/database.ts";
import { SavedSqlNameConflictError, useSavedSqlStore } from "../../apps/desktop/src/stores/savedSqlStore.ts";
import { useQueryStore } from "../../apps/desktop/src/stores/queryStore.ts";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastMock }) }));

const apiMock = vi.hoisted(() => ({
  loadSavedSqlLibrary: vi.fn<() => Promise<SavedSqlLibrary>>(),
  loadSavedSqlFile: vi.fn<(id: string) => Promise<SavedSqlFile | null>>(),
  saveSavedSqlFolder: vi.fn<(folder: SavedSqlFolder) => Promise<SavedSqlFolder>>(),
  updateSavedSqlTargets: vi.fn(async (updates: SavedSqlTargetUpdate[]): Promise<(string | null)[]> => updates.map(() => null)),
  deleteSavedSqlFile: vi.fn<(id: string, undoSnapshot?: boolean) => Promise<SavedSqlFile | null>>(),
  saveSavedSqlFile: vi.fn<(file: SavedSqlFile, restore?: boolean) => Promise<SavedSqlFile>>(),
  restoreSavedSqlFileLocation: vi.fn<(id: string, fromFolderId: string | undefined, toFolderId: string | undefined, orderIndex: number) => Promise<void>>(),
  syncSavedSqlDirectory: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/lib/backend/api", () => apiMock);

beforeEach(() => {
  setActivePinia(createPinia());
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [] });
  apiMock.loadSavedSqlFile.mockResolvedValue(null);
  apiMock.saveSavedSqlFolder.mockImplementation(async (folder) => folder);
  apiMock.deleteSavedSqlFile.mockResolvedValue(null);
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
  apiMock.restoreSavedSqlFileLocation.mockResolvedValue();
  apiMock.syncSavedSqlDirectory.mockResolvedValue();
  vi.clearAllMocks();
});

test("tracks saved SQL library loading and supports retry after failure", async () => {
  let resolveLoad: ((library: SavedSqlLibrary) => void) | undefined;
  apiMock.loadSavedSqlLibrary.mockImplementationOnce(
    () =>
      new Promise<SavedSqlLibrary>((resolve) => {
        resolveLoad = resolve;
      }),
  );

  const store = useSavedSqlStore();
  assert.equal(store.loadState, "idle");

  const loading = store.initFromStorage();
  assert.equal(store.loadState, "loading");
  await Promise.resolve();
  resolveLoad?.({ folders: [], files: [] });
  await loading;

  assert.equal(store.loadState, "loaded");
  assert.equal(store.isLoaded, true);

  setActivePinia(createPinia());
  const retryingStore = useSavedSqlStore();
  apiMock.loadSavedSqlLibrary.mockRejectedValueOnce(new Error("storage unavailable"));
  await assert.rejects(retryingStore.initFromStorage(), /storage unavailable/);
  assert.equal(retryingStore.loadState, "failed");

  apiMock.loadSavedSqlLibrary.mockResolvedValueOnce({ folders: [], files: [] });
  await retryingStore.initFromStorage();
  assert.equal(retryingStore.loadState, "loaded");
});

test("concurrent saved SQL folder creates reuse the same pending folder", async () => {
  let resolveSave: ((folder: SavedSqlFolder) => void) | undefined;
  apiMock.saveSavedSqlFolder.mockImplementation(
    (folder) =>
      new Promise<SavedSqlFolder>((resolve) => {
        resolveSave = () => resolve(folder);
      }),
  );

  const store = useSavedSqlStore();
  const first = store.createFolder("conn-1", "新建文件夹");
  const second = store.createFolder("conn-1", "新建文件夹");

  assert.equal(apiMock.saveSavedSqlFolder.mock.calls.length, 1);
  resolveSave?.(apiMock.saveSavedSqlFolder.mock.calls[0]![0]);

  const [firstFolder, secondFolder] = await Promise.all([first, second]);

  assert.equal(firstFolder.id, secondFolder.id);
  assert.equal(store.folders.length, 1);
  assert.equal(store.folders[0]?.id, firstFolder.id);
});

test("creates a nested SQL folder under the requested parent", async () => {
  const root: SavedSqlFolder = {
    id: "root",
    connectionId: "conn-1",
    name: "Root",
    orderIndex: 0,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  };
  const sibling: SavedSqlFolder = {
    id: "child-1",
    connectionId: "conn-1",
    parentFolderId: "root",
    name: "Existing child",
    orderIndex: 0,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [root, sibling], files: [] });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const child = await store.createFolder("conn-1", "Nested child", "root");

  assert.equal(child.parentFolderId, "root");
  assert.equal(child.connectionId, "conn-1");
  assert.equal(child.orderIndex, 1);
  assert.equal(apiMock.saveSavedSqlFolder.mock.calls.at(-1)?.[0].parentFolderId, "root");
  assert.deepEqual(
    store.listChildFolders("conn-1", "root").map((folder) => folder.id),
    ["child-1", child.id],
  );
});

test("does not move a SQL folder into its own descendant", async () => {
  const root: SavedSqlFolder = {
    id: "root",
    connectionId: "conn-1",
    name: "Root",
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  };
  const child: SavedSqlFolder = {
    id: "child",
    connectionId: "conn-1",
    parentFolderId: "root",
    name: "Child",
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [root, child], files: [] });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  await store.moveFolderToFolder("root", "child");

  assert.equal(store.allFolders.find((folder) => folder.id === "root")?.parentFolderId, undefined);
  assert.equal(apiMock.saveSavedSqlFolder.mock.calls.length, 0);
});

test("saved SQL summaries load file content on demand", async () => {
  const summaryFile: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "large.sql",
    database: "",
    sql: "",
    sqlLoaded: false,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  const loadedFile = { ...summaryFile, sql: "SELECT 1;", sqlLoaded: true };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [summaryFile] });
  apiMock.loadSavedSqlFile.mockResolvedValue(loadedFile);

  const store = useSavedSqlStore();
  await store.initFromStorage();

  assert.equal(store.files[0]?.sql, "");
  assert.equal(store.files[0]?.sqlLoaded, false);

  const hydrated = await store.ensureFileContent("sql-1");

  assert.equal(hydrated?.sql, "SELECT 1;");
  assert.equal(store.files[0]?.sql, "SELECT 1;");
  assert.equal(apiMock.loadSavedSqlFile.mock.calls.length, 1);
});

test("changing a saved SQL execution target persists the latest target", async () => {
  const file: SavedSqlFile = {
    id: "sql-target",
    connectionId: "conn-1",
    name: "query.sql",
    database: "db-1",
    catalog: "hive",
    schema: "public",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.updateFileExecutionTarget("sql-target", {
    connectionId: "conn-2",
    database: "db-2",
    catalog: "iceberg",
    schema: "app",
  });

  const saved = apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0];
  assert.equal(saved?.connectionId, "conn-2");
  assert.equal(saved?.database, "db-2");
  assert.equal(saved?.catalog, "iceberg");
  assert.equal(saved?.schema, "app");
  assert.equal(saved?.sql, file.sql);
  assert.equal(saved?.name, file.name);
  assert.deepEqual(
    {
      connectionId: store.getFile("sql-target")?.connectionId,
      database: store.getFile("sql-target")?.database,
      catalog: store.getFile("sql-target")?.catalog,
      schema: store.getFile("sql-target")?.schema,
    },
    { connectionId: "conn-2", database: "db-2", catalog: "iceberg", schema: "app" },
  );
});

test("rapid saved SQL target changes persist only the latest target", async () => {
  const file: SavedSqlFile = {
    id: "sql-target",
    connectionId: "conn-1",
    name: "query.sql",
    database: "db-1",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });
  apiMock.saveSavedSqlFile.mockImplementation(async (value) => value);

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const first = store.updateFileExecutionTarget("sql-target", { connectionId: "conn-2", database: "db-2" });
  const second = store.updateFileExecutionTarget("sql-target", { connectionId: "conn-3", database: "db-3" });

  await Promise.all([first, second]);

  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].connectionId, "conn-3");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].database, "db-3");
  assert.equal(store.getFile("sql-target")?.connectionId, "conn-3");
});

test("changing only the saved SQL catalog persists the new catalog", async () => {
  const file: SavedSqlFile = {
    id: "sql-catalog-target",
    connectionId: "conn-1",
    name: "query.sql",
    database: "sales",
    catalog: "hive",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  await store.updateFileExecutionTarget("sql-catalog-target", {
    connectionId: "conn-1",
    database: "sales",
    catalog: "iceberg",
  });

  assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].catalog, "iceberg");
  assert.equal(store.getFile("sql-catalog-target")?.catalog, "iceberg");
});

test("saved SQL target changes roll back when persistence fails", async () => {
  const file: SavedSqlFile = {
    id: "sql-target",
    connectionId: "conn-1",
    name: "query.sql",
    database: "db-1",
    schema: "public",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });
  apiMock.saveSavedSqlFile.mockRejectedValueOnce(new Error("disk full"));

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await assert.rejects(store.updateFileExecutionTarget("sql-target", { connectionId: "conn-2", database: "db-2", schema: "app" }), /disk full/);
  assert.deepEqual(
    {
      connectionId: store.getFile("sql-target")?.connectionId,
      database: store.getFile("sql-target")?.database,
      schema: store.getFile("sql-target")?.schema,
    },
    { connectionId: "conn-1", database: "db-1", schema: "public" },
  );
});

test("changing a saved SQL connection rejects a duplicate name in the destination folder", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-target",
      connectionId: "conn-1",
      catalog: "hive",
      name: "query.sql",
      database: "db-1",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
    {
      id: "sql-existing",
      connectionId: "conn-2",
      catalog: "hive",
      name: "QUERY.SQL",
      database: "db-2",
      sql: "SELECT 2;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await assert.rejects(store.updateFileExecutionTarget("sql-target", { connectionId: "conn-2", catalog: "hive", database: "db-2" }), /already exists/);

  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
  assert.equal(store.getFile("sql-target")?.database, "db-1");
  assert.equal(store.getFile("sql-target")?.connectionId, "conn-1");
});

test("empty and deleted-connection SQL files remain in the library", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "unassociated",
      connectionId: "",
      name: "unassociated.sql",
      database: "",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
    {
      id: "deleted",
      connectionId: "deleted-connection",
      name: "deleted.sql",
      database: "",
      sql: "SELECT 2;",
      sqlLoaded: true,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  assert.deepEqual(
    store.allFiles.map((item) => item.id),
    ["deleted", "unassociated"],
  );
});

test("saving an existing SQL file without folderId keeps its folder", async () => {
  const file: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    folderId: "folder-1",
    name: "query.sql",
    database: "db",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  const saved = await store.saveFile({
    id: "sql-1",
    connectionId: "conn-2",
    name: "query.sql",
    database: "other_db",
    sql: "SELECT 1;",
  });

  assert.equal(saved.folderId, "folder-1");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls[0]?.[0].folderId, "folder-1");
  assert.equal(store.getFile("sql-1")?.folderId, "folder-1");
});

test("saving an existing SQL file with root folder explicitly moves it to root", async () => {
  const file: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    folderId: "folder-1",
    name: "query.sql",
    database: "db",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  const saved = await store.saveFile({
    id: "sql-1",
    connectionId: "conn-1",
    folderId: undefined,
    name: "query.sql",
    database: "db",
    sql: "SELECT 1;",
  });

  assert.equal(saved.folderId, undefined);
  assert.equal(apiMock.saveSavedSqlFile.mock.calls[0]?.[0].folderId, undefined);
  assert.equal(store.getFile("sql-1")?.folderId, undefined);
});

test.each(["", "analytics"])("new SQL files use folder-scoped names with database %j", async (database) => {
  const existing: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    folderId: "folder-1",
    name: "query.sql",
    database,
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [existing] });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  const saved = await store.saveFile({
    connectionId: "conn-1",
    folderId: "folder-2",
    name: "QUERY.SQL",
    database,
    sql: "SELECT 2;",
  });
  await assert.rejects(
    store.saveFile({
      connectionId: "conn-1",
      folderId: "folder-1",
      name: "Query",
      database,
      sql: "SELECT 3;",
    }),
    /already exists/,
  );

  assert.equal(saved.folderId, "folder-2");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
});

test("moving multiple saved SQL files to a folder keeps existing target files", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-1",
      connectionId: "conn-1",
      name: "one.sql",
      database: "db",
      sql: "SELECT 1;",
      orderIndex: 0,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
    {
      id: "sql-2",
      connectionId: "conn-1",
      name: "two.sql",
      database: "db",
      sql: "SELECT 2;",
      orderIndex: 1,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
    {
      id: "sql-3",
      connectionId: "conn-1",
      folderId: "folder-1",
      name: "three.sql",
      database: "db",
      sql: "SELECT 3;",
      orderIndex: 0,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.moveFilesToFolder(["sql-1", "sql-2"], "folder-1");

  assert.deepEqual(
    store.filesInFolder("folder-1").map((file) => [file.id, file.folderId, file.orderIndex]),
    [
      ["sql-3", "folder-1", 0],
      ["sql-1", "folder-1", 1],
      ["sql-2", "folder-1", 2],
    ],
  );
  assert.deepEqual(
    store.filesWithoutFolder().map((file) => file.id),
    [],
  );
});

test("moving selected files already in the target folder keeps them in place", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-1",
      connectionId: "conn-1",
      name: "one.sql",
      database: "db",
      sql: "SELECT 1;",
      orderIndex: 0,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
    {
      id: "sql-2",
      connectionId: "conn-1",
      folderId: "folder-1",
      name: "two.sql",
      database: "db",
      sql: "SELECT 2;",
      orderIndex: 0,
      createdAt: "2026-06-27T00:00:00.000Z",
      updatedAt: "2026-06-27T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.moveFilesToFolder(["sql-1", "sql-2"], "folder-1");

  assert.deepEqual(
    store.filesInFolder("folder-1").map((file) => file.id),
    ["sql-2", "sql-1"],
  );
});

test.each(["single", "batch", "reorder", "save"] as const)("moving a database-associated SQL file via %s rejects a duplicate name in the destination folder", async (method) => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-1",
      connectionId: "conn-1",
      folderId: "folder-1",
      name: "report.sql",
      database: "analytics",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
    {
      id: "sql-2",
      connectionId: "conn-1",
      folderId: "folder-2",
      name: "REPORT.SQL",
      database: "analytics",
      sql: "SELECT 2;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  const move = () => {
    if (method === "batch") return store.moveFilesToFolder(["sql-1"], "folder-2");
    if (method === "reorder") return store.reorderFiles("sql-1", "sql-2", "before");
    if (method === "save") return store.saveFile({ ...files[0]!, folderId: "folder-2" });
    return store.moveFileToFolder("sql-1", "folder-2");
  };
  await assert.rejects(move(), /already exists/);

  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
  assert.equal(store.getFile("sql-1")?.folderId, "folder-1");
});

test("renaming a saved SQL file syncs linked tab titles", async () => {
  const file: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "draft.sql",
    database: "db",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const savedSqlStore = useSavedSqlStore();
  await savedSqlStore.initFromStorage();

  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(file);
  const tab = queryStore.tabs.find((item) => item.id === tabId);
  assert.equal(tab?.title, "draft.sql");

  await savedSqlStore.renameFile("sql-1", "revenue.sql");

  assert.equal(savedSqlStore.getFile("sql-1")?.name, "revenue.sql");
  assert.equal(queryStore.tabs.find((item) => item.id === tabId)?.title, "revenue.sql");
});

test("renaming a saved SQL file allows the same name in another folder of the database", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-1",
      connectionId: "conn-1",
      catalog: "hive",
      folderId: "folder-1",
      name: "draft.sql",
      database: "analytics",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
    {
      id: "sql-2",
      connectionId: "conn-1",
      catalog: "hive",
      folderId: "folder-2",
      name: "Revenue.SQL",
      database: "analytics",
      sql: "SELECT 2;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.renameFile("sql-1", "revenue");

  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
  assert.equal(store.getFile("sql-1")?.name, "revenue.sql");
});

test("renaming a saved SQL file allows the same name in its folder across catalogs", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-hive",
      connectionId: "conn-1",
      catalog: "hive",
      name: "draft.sql",
      database: "analytics",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
    {
      id: "sql-iceberg",
      connectionId: "conn-1",
      catalog: "iceberg",
      name: "report.sql",
      database: "analytics",
      sql: "SELECT 2;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  await store.renameFile("sql-hive", "REPORT");

  assert.equal(store.getFile("sql-hive")?.name, "REPORT.sql");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
});

test("failed saved SQL rename releases the requested name for retry", async () => {
  const file: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "draft.sql",
    database: "analytics",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });
  apiMock.saveSavedSqlFile.mockRejectedValueOnce(new Error("disk full")).mockImplementation(async (value) => value);

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await assert.rejects(store.renameFile("sql-1", "revenue.sql"), /disk full/);
  await store.renameFile("sql-1", "revenue.sql");

  assert.equal(store.getFile("sql-1")?.name, "revenue.sql");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2);
});

test("copies saved SQL into the target database with a Navicat-style suffix", async () => {
  const folder: SavedSqlFolder = {
    id: "folder-1",
    connectionId: "conn-1",
    name: "Reports",
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  const source: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    folderId: "folder-1",
    name: "report.sql",
    database: "app",
    schema: "public",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  const firstCopy: SavedSqlFile = { ...source, id: "sql-2", name: "report_copy1.sql" };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [folder], files: [source, firstCopy] });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const copies = await store.copyFilesToDatabase([source.id], {
    connectionId: "conn-1",
    database: "app",
    schema: "public",
  });

  assert.equal(copies.length, 1);
  assert.equal(copies[0]?.name, "report_copy2.sql");
  assert.equal(copies[0]?.connectionId, "conn-1");
  assert.equal(copies[0]?.database, "app");
  assert.equal(copies[0]?.schema, "public");
  assert.equal(copies[0]?.folderId, "folder-1");
  assert.equal(copies[0]?.sql, "SELECT 1;");
});

test("hydrates saved SQL before copying it to another database", async () => {
  const summary: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "report.sql",
    database: "app",
    schema: "public",
    sql: "",
    sqlLoaded: false,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [summary] });
  apiMock.loadSavedSqlFile.mockResolvedValue({ ...summary, sql: "SELECT * FROM reports;", sqlLoaded: true });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const [copy] = await store.copyFilesToDatabase([summary.id], {
    connectionId: "conn-2",
    database: "analytics",
    schema: "reporting",
  });

  assert.equal(copy?.name, "report_copy1.sql");
  assert.equal(copy?.connectionId, "conn-2");
  assert.equal(copy?.database, "analytics");
  assert.equal(copy?.schema, "reporting");
  assert.equal(copy?.sql, "SELECT * FROM reports;");
  assert.equal(apiMock.loadSavedSqlFile.mock.calls.length, 1);
});

test("concurrent saved SQL pastes can reuse copy names in different databases", async () => {
  const source: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "report.sql",
    database: "analytics",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [source] });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const [first, second] = await Promise.all([store.copyFilesToDatabase([source.id], { connectionId: "conn-1", catalog: "hive", database: "analytics" }), store.copyFilesToDatabase([source.id], { connectionId: "conn-1", catalog: "hive", database: "other" })]);

  assert.deepEqual([first[0]?.name, second[0]?.name].sort(), ["report_copy1.sql", "report_copy1.sql"]);
  assert.equal(first[0]?.catalog, "hive");
  assert.equal(second[0]?.catalog, "hive");
});

test("saved SQL paste skips a copy name reserved by a concurrent rename", async () => {
  const files: SavedSqlFile[] = [
    {
      id: "sql-source",
      connectionId: "conn-1",
      name: "report.sql",
      database: "analytics",
      sql: "SELECT 1;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
    {
      id: "sql-rename",
      connectionId: "conn-1",
      name: "draft.sql",
      database: "analytics",
      sql: "SELECT 2;",
      sqlLoaded: true,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    },
  ];
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });
  let finishRename: (() => void) | undefined;
  apiMock.saveSavedSqlFile.mockImplementation((file) =>
    file.id === "sql-rename"
      ? new Promise<SavedSqlFile>((resolve) => {
          finishRename = () => resolve(file);
        })
      : Promise.resolve(file),
  );

  const store = useSavedSqlStore();
  await store.initFromStorage();

  const rename = store.renameFile("sql-rename", "report_copy1.sql");
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1));
  const [copy] = await store.copyFilesToDatabase(["sql-source"], {
    connectionId: "conn-1",
    database: "analytics",
  });
  finishRename?.();
  await rename;

  assert.equal(copy?.name, "report_copy2.sql");
  assert.equal(store.getFile("sql-rename")?.name, "report_copy1.sql");
});

test("failed saved SQL paste releases its reserved copy name for retry", async () => {
  const source: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "report.sql",
    database: "analytics",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [source] });
  apiMock.saveSavedSqlFile.mockRejectedValueOnce(new Error("disk full")).mockImplementation(async (file) => file);

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const target = { connectionId: "conn-1", catalog: "hive", database: "analytics" };

  await assert.rejects(store.copyFilesToDatabase([source.id], target), /disk full/);
  const [retry] = await store.copyFilesToDatabase([source.id], target);

  assert.equal(retry?.name, "report_copy1.sql");
});

test("usage updates do not invalidate the saved SQL database tree", async () => {
  const source: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "report.sql",
    database: "analytics",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [source] });

  const store = useSavedSqlStore();
  await store.initFromStorage();
  const treeVersion = store.treeVersion;
  const contentVersion = store.version;

  await store.recordFileUsage(source.id);

  assert.equal(store.treeVersion, treeVersion);
  assert.ok(store.version > contentVersion);
});

test("renaming a saved SQL tab renames the library file in sync", async () => {
  const file: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "draft.sql",
    database: "db",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const savedSqlStore = useSavedSqlStore();
  await savedSqlStore.initFromStorage();

  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(file);

  assert.equal(await queryStore.renameTab(tabId, " Revenue checks "), true);

  assert.equal(queryStore.tabs.find((item) => item.id === tabId)?.title, "Revenue checks.sql");
  assert.equal(savedSqlStore.getFile("sql-1")?.name, "Revenue checks.sql");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
});

test("renaming a saved SQL tab keeps uppercase .SQL extension without double-appending", async () => {
  const file: SavedSqlFile = {
    id: "sql-1",
    connectionId: "conn-1",
    name: "report.SQL",
    database: "db",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-06-27T00:00:00.000Z",
    updatedAt: "2026-06-27T00:00:00.000Z",
  };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });

  const savedSqlStore = useSavedSqlStore();
  await savedSqlStore.initFromStorage();

  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(file);

  assert.equal(await queryStore.renameTab(tabId, "report.SQL"), true);
  await Promise.resolve();

  assert.equal(queryStore.tabs.find((item) => item.id === tabId)?.title, "report.SQL");
  assert.equal(savedSqlStore.getFile("sql-1")?.name, "report.SQL");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
});

test("renaming a saved SQL tab persists the renamed library file", async () => {
  const file: SavedSqlFile = { id: "sql-1", connectionId: "conn-1", name: "draft.sql", database: "db", sql: "SELECT 1;", sqlLoaded: true, createdAt: "2026-06-27T00:00:00.000Z", updatedAt: "2026-06-27T00:00:00.000Z" };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [file] });
  const savedSqlStore = useSavedSqlStore();
  await savedSqlStore.initFromStorage();
  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(file);
  assert.equal(await queryStore.renameTab(tabId, "broken"), true);
  assert.equal(queryStore.tabs.find((item) => item.id === tabId)?.title, "broken.sql");
  assert.equal(savedSqlStore.getFile("sql-1")?.name, "broken.sql");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
});

test.each([
  { change: "database", connectionId: "conn-1", catalog: "hive", database: "other" },
  { change: "catalog", connectionId: "conn-1", catalog: "iceberg", database: "analytics" },
  { change: "connection", connectionId: "conn-2", catalog: "hive", database: "analytics" },
])("changing the execution $change allows the same SQL name in another folder", async ({ change: _change, ...target }) => {
  const source: SavedSqlFile = {
    id: "source",
    connectionId: "conn-1",
    folderId: "folder-1",
    catalog: "hive",
    database: "analytics",
    name: "report.sql",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  const existing = { ...source, ...target, id: "existing", folderId: "folder-2", name: "REPORT.SQL" };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [source, existing] });
  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.updateFileExecutionTarget(source.id, target);

  assert.deepEqual({ connectionId: store.getFile(source.id)?.connectionId, catalog: store.getFile(source.id)?.catalog, database: store.getFile(source.id)?.database }, target);
  assert.equal(store.getFile(source.id)?.folderId, "folder-1");
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
});

test("creating a SQL file scopes names by connection, catalog, database, and folder", async () => {
  const store = useSavedSqlStore();
  await store.saveFile({ connectionId: "conn-1", catalog: "hive", folderId: "folder-1", name: "report.sql", database: "analytics", sql: "SELECT 1;" });
  await store.saveFile({ connectionId: "conn-1", catalog: "hive", folderId: "folder-1", name: "REPORT", database: "reporting", sql: "SELECT 2;" });
  await store.saveFile({ connectionId: "conn-1", catalog: "iceberg", folderId: "folder-1", name: "report", database: "analytics", sql: "SELECT 3;" });

  await assert.rejects(store.saveFile({ connectionId: "conn-1", catalog: "hive", folderId: "folder-1", name: "REPORT", database: "analytics", sql: "SELECT 4;" }), /already exists/);

  assert.equal(store.files.length, 3);
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 3);
});

test("same SQL names remain independent across connections in the root folder", async () => {
  const store = useSavedSqlStore();
  await store.saveFile({ connectionId: "conn-1", name: "report.sql", database: "analytics", sql: "SELECT 1;" });
  await store.saveFile({ connectionId: "conn-2", name: "REPORT", database: "analytics", sql: "SELECT 2;" });

  assert.equal(store.files.length, 2);
});

test("SQL copy names ignore files in other folders of the same database", async () => {
  const folder: SavedSqlFolder = {
    id: "folder-1",
    connectionId: "conn-1",
    name: "Reports",
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
  const source: SavedSqlFile = {
    ...folder,
    id: "source",
    folderId: folder.id,
    name: "report.sql",
    database: "analytics",
    sql: "SELECT 1;",
    sqlLoaded: true,
  };
  const other = { ...source, id: "other", folderId: "folder-2", name: "report_copy1.sql" };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [folder], files: [source, other] });
  const store = useSavedSqlStore();
  await store.initFromStorage();

  const [copy] = await store.copyFilesToDatabase([source.id], { connectionId: "conn-1", database: "analytics" });

  assert.equal(copy?.name, "report_copy1.sql");
  assert.equal(copy?.folderId, "folder-1");
});


test.each(["database", "catalog"])("a conflicting saved SQL %s switch restores the tab and permits saving again", async (change) => {
  const savedSqlStore = useSavedSqlStore();
  const original = await savedSqlStore.saveFile({ connectionId: "conn-1", catalog: "hive", database: "analytics", name: "report.sql", schema: "public", sql: "SELECT 1;" });
  await savedSqlStore.saveFile({ connectionId: "conn-1", catalog: change === "catalog" ? "iceberg" : "hive", database: change === "database" ? "other" : "analytics", name: "report.sql", sql: "SELECT 2;" });
  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(original, { targetMode: "saved" });
  if (change === "database") queryStore.updateDatabase(tabId, "other");
  else queryStore.updateCatalog(tabId, "iceberg", "analytics");

  await vi.waitFor(() => assert.equal(toastMock.mock.calls.length, 1));
  const tab = queryStore.tabs.find((item) => item.id === tabId)!;
  assert.deepEqual([tab.database, tab.catalog, tab.schema], ["analytics", "hive", "public"]);
  assert.equal(savedSqlStore.getFile(original.id)?.database, tab.database);
  assert.equal(savedSqlStore.getFile(original.id)?.catalog, tab.catalog);
  assert.ok(toastMock.mock.calls[0]?.[0].includes("report.sql"));
  await savedSqlStore.saveFile({ ...original, database: tab.database, catalog: tab.catalog, schema: tab.schema, sql: "SELECT 3;" });
  assert.equal(savedSqlStore.getFile(original.id)?.sql, "SELECT 3;");
});

test("an older failed target save does not roll back a newer database selection", async () => {
  const savedSqlStore = useSavedSqlStore();
  const original = await savedSqlStore.saveFile({ connectionId: "conn-1", database: "first", name: "report.sql", sql: "SELECT 1;" });
  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(original, { targetMode: "saved" });
  let rejectSave: (error: Error) => void = () => { throw new Error("save has not started"); };
  apiMock.saveSavedSqlFile.mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
  queryStore.updateDatabase(tabId, "second");
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2));
  queryStore.updateDatabase(tabId, "third");
  rejectSave(new Error("disk full"));
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].database, "third"));
  assert.equal(queryStore.tabs.find((item) => item.id === tabId)?.database, "third");
  assert.equal(savedSqlStore.getFile(original.id)?.database, "third");
  assert.equal(toastMock.mock.calls.length, 0);
});


test("a target save failure after query store disposal does not restore tabs or notify", async () => {
  const savedSqlStore = useSavedSqlStore();
  const original = await savedSqlStore.saveFile({ connectionId: "conn-1", database: "first", name: "report.sql", sql: "SELECT 1;" });
  const queryStore = useQueryStore();
  const tabId = queryStore.openSavedSql(original, { targetMode: "saved" });
  let rejectSave: (error: Error) => void = () => { throw new Error("save has not started"); };
  apiMock.saveSavedSqlFile.mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
  queryStore.updateDatabase(tabId, "second");
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2));
  queryStore.$dispose();
  rejectSave(new Error("disk full"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(queryStore.tabs.find((item) => item.id === tabId)?.database, "second");
  assert.equal(toastMock.mock.calls.length, 0);
});

function deferredSavedSqlFile() {
  let resolve!: (file: SavedSqlFile) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<SavedSqlFile>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function targetReservationFile(overrides: Partial<SavedSqlFile> = {}): SavedSqlFile {
  return {
    id: "source",
    connectionId: "conn-1",
    catalog: "hive",
    database: "first",
    folderId: "folder-1",
    name: "report.sql",
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    ...overrides,
  };
}

function targetReservationTarget(database: string) {
  return { connectionId: "conn-1", catalog: "hive", database };
}

test.each([
  { change: "database", target: { connectionId: "conn-1", catalog: "hive", database: "second" } },
  { change: "catalog", target: { connectionId: "conn-1", catalog: "iceberg", database: "first" } },
  { change: "connection", target: { connectionId: "conn-2", catalog: "hive", database: "first" } },
].flatMap((scenario) => [true, false].map((succeeds) => ({ ...scenario, succeeds }))))(
  "target source reservation protects the original $change scope until completion (success=$succeeds)",
  async ({ target, succeeds }) => {
    const original = targetReservationFile();
    apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [original] });
    const pending = deferredSavedSqlFile();
    apiMock.saveSavedSqlFile.mockImplementation((file) => file.id === original.id ? pending.promise : Promise.resolve(file));
    const store = useSavedSqlStore();
    await store.initFromStorage();

    const move = store.updateFileExecutionTarget(original.id, target).catch((error) => error);
    const immediateCreate = store.saveFile({ ...original, id: undefined, name: "REPORT" }).catch((error) => error);
    await vi.waitFor(() => assert.ok(apiMock.saveSavedSqlFile.mock.calls.some(([file]) => file.id === original.id)));
    const pendingCreate = await store.saveFile({ ...original, id: undefined }).catch((error) => error);
    await assert.rejects(store.saveFile({ ...original, ...target, id: undefined }), SavedSqlNameConflictError);
    await store.saveFile({ ...original, id: undefined, folderId: "other-folder" });

    if (succeeds) pending.resolve({ ...original, ...target });
    else pending.reject(new Error("disk full"));
    const result = await move;

    assert.ok(await immediateCreate instanceof SavedSqlNameConflictError);
    assert.ok(pendingCreate instanceof SavedSqlNameConflictError);
    assert.equal(result instanceof Error, !succeeds);
    assert.deepEqual(
      [store.getFile(original.id)?.connectionId, store.getFile(original.id)?.catalog, store.getFile(original.id)?.database],
      succeeds ? [target.connectionId, target.catalog, target.database] : [original.connectionId, original.catalog, original.database],
    );

    apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
    if (!succeeds) {
      await assert.rejects(store.saveFile({ ...original, id: undefined }), SavedSqlNameConflictError);
      await store.saveFile({ ...original, ...target, id: undefined });
      await store.updateFileExecutionTarget(original.id, { ...target, database: "final" });
    }
    await store.saveFile({ ...original, id: undefined });
  },
);

test("target source reservation transfers to B when A to B succeeds and queued C fails", async () => {
  const original = targetReservationFile();
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [original] });
  const middle = deferredSavedSqlFile();
  const latest = deferredSavedSqlFile();
  apiMock.saveSavedSqlFile.mockImplementation((file) => {
    if (file.id !== original.id) return Promise.resolve(file);
    return file.database === "second" ? middle.promise : latest.promise;
  });
  const store = useSavedSqlStore();
  await store.initFromStorage();

  const firstMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("second"));
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1));
  const lastMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("third")).catch((error) => error);
  await assert.rejects(store.saveFile({ ...original, id: undefined, database: "second" }), SavedSqlNameConflictError);
  middle.resolve({ ...original, database: "second" });
  await firstMove;
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2));
  await store.saveFile({ ...original, id: undefined });
  const middleCreate = await store.saveFile({ ...original, id: undefined, database: "second" }).catch((error) => error);
  await assert.rejects(store.saveFile({ ...original, id: undefined, database: "third" }), SavedSqlNameConflictError);

  latest.reject(new Error("latest save failed"));
  assert.match((await lastMove).message, /latest save failed/);
  assert.ok(middleCreate instanceof SavedSqlNameConflictError);
  assert.equal(store.getFile(original.id)?.database, "second");
  await assert.rejects(store.saveFile({ ...original, id: undefined, database: "second" }), SavedSqlNameConflictError);
  await store.saveFile({ ...original, id: undefined, database: "third" });
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
  await store.updateFileExecutionTarget(original.id, targetReservationTarget("final"));
  await store.saveFile({ ...original, id: undefined, database: "second" });
});

test.each([true, false])("target source reservation survives a superseded failed save (latest success=%s)", async (succeeds) => {
  const original = targetReservationFile();
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [original] });
  const middle = deferredSavedSqlFile();
  const latest = deferredSavedSqlFile();
  apiMock.saveSavedSqlFile.mockImplementation((file) => {
    if (file.id !== original.id) return Promise.resolve(file);
    return file.database === "second" ? middle.promise : latest.promise;
  });
  const store = useSavedSqlStore();
  await store.initFromStorage();

  const firstMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("second")).catch((error) => error);
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1));
  const lastMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("third")).catch((error) => error);
  middle.reject(new Error("superseded save failed"));
  assert.match((await firstMove).message, /superseded save failed/);
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2));
  assert.equal(store.getFile(original.id)?.database, "third");
  await store.saveFile({ ...original, id: undefined, database: "second" });
  const sourceCreate = await store.saveFile({ ...original, id: undefined }).catch((error) => error);

  if (succeeds) latest.resolve({ ...original, database: "third" });
  else latest.reject(new Error("latest save failed"));
  assert.equal((await lastMove) instanceof Error, !succeeds);
  assert.ok(sourceCreate instanceof SavedSqlNameConflictError);
  assert.equal(store.getFile(original.id)?.database, succeeds ? "third" : "first");
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
  if (!succeeds) {
    await assert.rejects(store.saveFile({ ...original, id: undefined }), SavedSqlNameConflictError);
    await store.saveFile({ ...original, id: undefined, database: "third" });
    await store.updateFileExecutionTarget(original.id, targetReservationTarget("final"));
  }
  await store.saveFile({ ...original, id: undefined });
});

test.each([true, false])("target source reservation survives skipped coalesced revisions (success=%s)", async (succeeds) => {
  const original = targetReservationFile();
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [original] });
  const pending = deferredSavedSqlFile();
  apiMock.saveSavedSqlFile.mockImplementation((file) => file.id === original.id ? pending.promise : Promise.resolve(file));
  const store = useSavedSqlStore();
  await store.initFromStorage();

  const firstMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("second"));
  const skippedMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("third"));
  const lastMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("fourth")).catch((error) => error);
  const immediateCreate = store.saveFile({ ...original, id: undefined }).catch((error) => error);
  await Promise.all([firstMove, skippedMove]);
  await vi.waitFor(() => assert.ok(apiMock.saveSavedSqlFile.mock.calls.some(([file]) => file.id === original.id)));
  await store.saveFile({ ...original, id: undefined, database: "second" });
  await store.saveFile({ ...original, id: undefined, database: "third" });
  if (succeeds) pending.resolve({ ...original, database: "fourth" });
  else pending.reject(new Error("disk full"));
  assert.equal((await lastMove) instanceof Error, !succeeds);

  assert.ok(await immediateCreate instanceof SavedSqlNameConflictError);
  assert.deepEqual(apiMock.saveSavedSqlFile.mock.calls.filter(([file]) => file.id === original.id).map(([file]) => file.database), ["fourth"]);
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
  if (!succeeds) {
    assert.equal(store.getFile(original.id)?.database, "first");
    await assert.rejects(store.saveFile({ ...original, id: undefined }), SavedSqlNameConflictError);
    await store.saveFile({ ...original, id: undefined, database: "fourth" });
    await store.updateFileExecutionTarget(original.id, targetReservationTarget("final"));
  }
  await store.saveFile({ ...original, id: undefined });
});

test.each([true, false].flatMap((superseded) => [true, false].map((succeeds) => ({ superseded, succeeds }))))(
  "target source reservation covers lazy hydration (superseded=$superseded, success=$succeeds)",
  async ({ superseded, succeeds }) => {
    const original = targetReservationFile();
    apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [{ ...original, sql: "", sqlLoaded: false }] });
    const hydration = deferredSavedSqlFile();
    const pending = deferredSavedSqlFile();
    apiMock.loadSavedSqlFile.mockReturnValueOnce(hydration.promise);
    apiMock.saveSavedSqlFile.mockImplementation((file) => file.id === original.id ? pending.promise : Promise.resolve(file));
    const store = useSavedSqlStore();
    await store.initFromStorage();

    const firstMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("second")).catch((error) => error);
    await vi.waitFor(() => assert.equal(apiMock.loadSavedSqlFile.mock.calls.length, 1));
    const sourceDuringLoad = await store.saveFile({ ...original, id: undefined }).catch((error) => error);
    const database = superseded ? "third" : "second";
    const lastMove = superseded ? store.updateFileExecutionTarget(original.id, targetReservationTarget(database)).catch((error) => error) : firstMove;
    hydration.resolve(original);
    await vi.waitFor(() => assert.ok(apiMock.saveSavedSqlFile.mock.calls.some(([file]) => file.id === original.id)));
    const sourceDuringSave = await store.saveFile({ ...original, id: undefined }).catch((error) => error);
    if (succeeds) pending.resolve({ ...original, database });
    else pending.reject(new Error("disk full"));
    await firstMove;
    assert.equal((await lastMove) instanceof Error, !succeeds);

    assert.ok(sourceDuringLoad instanceof SavedSqlNameConflictError);
    assert.ok(sourceDuringSave instanceof SavedSqlNameConflictError);
    assert.deepEqual(apiMock.saveSavedSqlFile.mock.calls.filter(([file]) => file.id === original.id).map(([file]) => [file.database, file.sql]), [[database, original.sql]]);
    assert.equal(store.getFile(original.id)?.database, succeeds ? database : "first");
    assert.equal(store.getFile(original.id)?.sql, original.sql);
    apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
    if (!succeeds) {
      await assert.rejects(store.saveFile({ ...original, id: undefined }), SavedSqlNameConflictError);
      await store.saveFile({ ...original, id: undefined, database });
      await store.updateFileExecutionTarget(original.id, targetReservationTarget("final"));
    }
    await store.saveFile({ ...original, id: undefined });
  },
);

test("target source reservation rolls back and cleans up when lazy hydration fails", async () => {
  const original = targetReservationFile();
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [{ ...original, sql: "", sqlLoaded: false }] });
  const hydration = deferredSavedSqlFile();
  apiMock.loadSavedSqlFile.mockReturnValueOnce(hydration.promise);
  const store = useSavedSqlStore();
  await store.initFromStorage();

  const move = store.updateFileExecutionTarget(original.id, targetReservationTarget("second")).catch((error) => error);
  await vi.waitFor(() => assert.equal(apiMock.loadSavedSqlFile.mock.calls.length, 1));
  hydration.reject(new Error("content unavailable"));
  assert.match((await move).message, /content unavailable/);
  assert.equal(store.getFile(original.id)?.database, "first");
  assert.equal(store.getFile(original.id)?.sqlLoaded, false);
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
  await assert.rejects(store.saveFile({ ...original, id: undefined }), SavedSqlNameConflictError);
  await store.saveFile({ ...original, id: undefined, database: "second" });
  apiMock.loadSavedSqlFile.mockResolvedValueOnce(original);
  await store.updateFileExecutionTarget(original.id, targetReservationTarget("final"));
  await store.saveFile({ ...original, id: undefined });
});

test("target source reservation permits schema and content updates to legacy duplicate names", async () => {
  const original = targetReservationFile();
  const duplicate = { ...original, id: "legacy-duplicate", name: "REPORT.SQL" };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [original, duplicate] });
  const store = useSavedSqlStore();
  await store.initFromStorage();

  await Promise.all([
    store.updateFileExecutionTarget(original.id, { ...targetReservationTarget("first"), schema: "public" }),
    store.updateFileExecutionTarget(duplicate.id, { ...targetReservationTarget("first"), schema: "app" }),
  ]);
  await store.saveFile({ ...original, schema: "public", sql: "SELECT 2;" });
  assert.equal(store.getFile(original.id)?.schema, "public");
  assert.equal(store.getFile(duplicate.id)?.schema, "app");
  assert.equal(store.getFile(original.id)?.sql, "SELECT 2;");
  await assert.rejects(store.saveFile({ ...original, id: undefined }), SavedSqlNameConflictError);
});

test("target source reservation retains each legacy duplicate owner until its move completes", async () => {
  const original = targetReservationFile();
  const duplicate = { ...original, id: "legacy-duplicate", name: "REPORT.SQL" };
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [original, duplicate] });
  const firstPending = deferredSavedSqlFile();
  const secondPending = deferredSavedSqlFile();
  apiMock.saveSavedSqlFile.mockImplementation((file) => {
    if (file.id === original.id) return firstPending.promise;
    if (file.id === duplicate.id) return secondPending.promise;
    return Promise.resolve(file);
  });
  const store = useSavedSqlStore();
  await store.initFromStorage();

  const firstMove = store.updateFileExecutionTarget(original.id, targetReservationTarget("second"));
  const secondMove = store.updateFileExecutionTarget(duplicate.id, targetReservationTarget("third")).catch((error) => error);
  await vi.waitFor(() => assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2));
  firstPending.resolve({ ...original, database: "second" });
  await firstMove;
  const sourceCreate = await store.saveFile({ ...original, id: undefined }).catch((error) => error);
  secondPending.reject(new Error("second owner failed"));
  assert.match((await secondMove).message, /second owner failed/);
  assert.ok(sourceCreate instanceof SavedSqlNameConflictError);
  assert.equal(store.getFile(duplicate.id)?.database, "first");
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => file);
  await store.updateFileExecutionTarget(duplicate.id, targetReservationTarget("final"));
  await store.saveFile({ ...original, id: undefined });
});

function scopeSeedFile(id: string, name: string, overrides: Partial<SavedSqlFile> = {}): SavedSqlFile {
  return {
    id,
    connectionId: "conn-1",
    database: "db-1",
    name,
    sql: "SELECT 1;",
    sqlLoaded: true,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
    ...overrides,
  };
}

test("a name conflict suggests the next free name in the same scope", async () => {
  apiMock.loadSavedSqlLibrary.mockResolvedValue({
    folders: [],
    files: [
      scopeSeedFile("sql-1", "query_3.sql"),
      // Same name in another database and in another folder must not shift the
      // suggestion for the root of db-1.
      scopeSeedFile("sql-2", "query_4.sql", { database: "db-2" }),
      scopeSeedFile("sql-3", "query_4.sql", { folderId: "folder-a" }),
    ],
  });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  // A third tab is titled `query_3`, which the library already holds, so saving
  // it has to fall through to the next free name instead of dead-ending.
  const conflict = await store.saveFile({ connectionId: "conn-1", database: "db-1", name: "query_3.sql", sql: "SELECT 1;" }).catch((error) => error);
  assert.ok(conflict instanceof SavedSqlNameConflictError);
  assert.equal(conflict.fileName, "query_3.sql");
  assert.equal(conflict.suggestedName, "query_4.sql");

  const saved = await store.saveFile({ connectionId: "conn-1", database: "db-1", name: conflict.suggestedName!, sql: "SELECT 1;" });
  assert.equal(saved.name, "query_4.sql");
});

test("a conflict suggestion also skips names reserved by in-flight saves", async () => {
  const pending = deferredSavedSqlFile();
  apiMock.saveSavedSqlFile.mockImplementation((file) => (file.name === "query_4.sql" ? pending.promise : Promise.resolve(file)));
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files: [scopeSeedFile("sql-1", "query_3.sql")] });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  const inFlight = store.saveFile({ connectionId: "conn-1", database: "db-1", name: "query_4.sql", sql: "SELECT 1;" });
  const conflict = await store.saveFile({ connectionId: "conn-1", database: "db-1", name: "query_3.sql", sql: "SELECT 2;" }).catch((error) => error);

  assert.ok(conflict instanceof SavedSqlNameConflictError);
  assert.equal(conflict.suggestedName, "query_5.sql");

  pending.resolve({ id: "sql-pending", connectionId: "conn-1", database: "db-1", name: "query_4.sql", sql: "SELECT 1;", sqlLoaded: true, createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" });
  await inFlight;
});

test("sortFolderFiles sorts files in a folder by name and updatedAt", async () => {
  apiMock.saveSavedSqlFile.mockImplementation((file) => Promise.resolve(file));
  apiMock.loadSavedSqlLibrary.mockResolvedValue({
    folders: [{ id: "folder-1", name: "My Folder", createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" }],
    files: [
      scopeSeedFile("sql-1", "cherry.sql", { folderId: "folder-1", orderIndex: 0, updatedAt: "2026-07-19T01:00:00.000Z" }),
      scopeSeedFile("sql-2", "apple.sql", { folderId: "folder-1", orderIndex: 1, updatedAt: "2026-07-19T03:00:00.000Z" }),
      scopeSeedFile("sql-3", "banana.sql", { folderId: "folder-1", orderIndex: 2, updatedAt: "2026-07-19T02:00:00.000Z" }),
      scopeSeedFile("sql-4", "other.sql", { folderId: "folder-2", orderIndex: 0 }),
    ],
  });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  // Sort by name-asc
  await store.sortFolderFiles("folder-1", "name-asc");
  assert.deepEqual(
    store.filesInFolder("folder-1").map((f) => f.name),
    ["apple.sql", "banana.sql", "cherry.sql"],
  );
  // Other folder unaffected
  assert.equal(store.filesInFolder("folder-2")[0]?.name, "other.sql");

  // Sort by name-desc
  await store.sortFolderFiles("folder-1", "name-desc");
  assert.deepEqual(
    store.filesInFolder("folder-1").map((f) => f.name),
    ["cherry.sql", "banana.sql", "apple.sql"],
  );

  // Sort by updated-desc (newest first)
  await store.sortFolderFiles("folder-1", "updated-desc");
  assert.deepEqual(
    store.filesInFolder("folder-1").map((f) => f.name),
    ["apple.sql", "banana.sql", "cherry.sql"],
  );

  // Sort by updated-asc (oldest first)
  await store.sortFolderFiles("folder-1", "updated-asc");
  assert.deepEqual(
    store.filesInFolder("folder-1").map((f) => f.name),
    ["cherry.sql", "banana.sql", "apple.sql"],
  );
});

test("sortFolderChildren sorts subfolders by name", async () => {
  apiMock.saveSavedSqlFolder.mockImplementation((folder) => Promise.resolve(folder));
  apiMock.loadSavedSqlLibrary.mockResolvedValue({
    folders: [
      { id: "parent", name: "Parent", createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" },
      { id: "c1", name: "Zebra", parentFolderId: "parent", orderIndex: 0, createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" },
      { id: "c2", name: "Alpha", parentFolderId: "parent", orderIndex: 1, createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" },
      { id: "c3", name: "Beta", parentFolderId: "parent", orderIndex: 2, createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" },
    ],
    files: [],
  });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.sortFolderChildren("parent", "name-asc");
  assert.deepEqual(
    store.allFolders.filter((f) => f.parentFolderId === "parent").map((f) => f.name),
    ["Alpha", "Beta", "Zebra"],
  );

  await store.sortFolderChildren("parent", "name-desc");
  assert.deepEqual(
    store.allFolders.filter((f) => f.parentFolderId === "parent").map((f) => f.name),
    ["Zebra", "Beta", "Alpha"],
  );
});

test("sortAllFolderFiles sorts files across all folders", async () => {
  apiMock.saveSavedSqlFile.mockImplementation((file) => Promise.resolve(file));
  apiMock.loadSavedSqlLibrary.mockResolvedValue({
    folders: [
      { id: "f1", name: "F1", createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" },
      { id: "f2", name: "F2", createdAt: "2026-07-19T00:00:00.000Z", updatedAt: "2026-07-19T00:00:00.000Z" },
    ],
    files: [
      scopeSeedFile("sql-1", "z.sql", { folderId: "f1", orderIndex: 0 }),
      scopeSeedFile("sql-2", "a.sql", { folderId: "f1", orderIndex: 1 }),
      scopeSeedFile("sql-3", "y.sql", { folderId: "f2", orderIndex: 0 }),
      scopeSeedFile("sql-4", "b.sql", { folderId: "f2", orderIndex: 1 }),
    ],
  });

  const store = useSavedSqlStore();
  await store.initFromStorage();

  await store.sortAllFolderFiles("name-asc");
  assert.deepEqual(
    store.filesInFolder("f1").map((f) => f.name),
    ["a.sql", "z.sql"],
  );
  assert.deepEqual(
    store.filesInFolder("f2").map((f) => f.name),
    ["b.sql", "y.sql"],
  );
});

const batchTarget = { connectionId: "dest", database: "test" };

async function setupTargetBatch(files: SavedSqlFile[]) {
  const { useConnectionStore } = await import("@/stores/connectionStore");
  useConnectionStore().connections.push({ id: "dest", db_type: "mysql" } as ConnectionConfig);
  apiMock.loadSavedSqlLibrary.mockResolvedValue({ folders: [], files });
  const store = useSavedSqlStore();
  await store.initFromStorage();
  return store;
}

test("changing 200 SQL files uses one metadata request and publishes one tree revision", async () => {
  const files = Array.from({ length: 200 }, (_, index) =>
    targetReservationFile({
      id: String(index),
      name: index + ".sql",
      sql: index % 2 ? "select 1;".repeat(100) : "",
      sqlLoaded: Boolean(index % 2),
      folderId: undefined,
    }),
  );
  const store = await setupTargetBatch(files);
  const tree = store.treeVersion;
  const ids = files.map((file) => file.id);
  const result = await store.updateFilesExecutionTarget([...ids, ids[0], "unknown"], batchTarget);
  assert.deepEqual(
    result.updated.map((file) => file.id),
    ids,
  );
  assert.equal(store.treeVersion, tree + 1);
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
  assert.equal(apiMock.loadSavedSqlFile.mock.calls.length, 0);
  assert.equal(apiMock.updateSavedSqlTargets.mock.calls.length, 1);
  const [updates] = apiMock.updateSavedSqlTargets.mock.calls[0];
  assert.equal(updates.length, 200);
  assert.ok(updates.every((update) => !("sql" in update) && update.connectionId === "dest" && update.database === "test" && update.catalog === undefined));
  assert.equal(store.getFile("0")?.sqlLoaded, false);
  assert.equal(store.getFile("1")?.sql, files[1].sql);
  const again = await store.updateFilesExecutionTarget(ids, batchTarget);
  assert.equal(again.succeeded.length, 200);
  assert.equal(again.updated.length, 0);
  assert.equal(apiMock.updateSavedSqlTargets.mock.calls.length, 1);
  assert.equal(store.treeVersion, tree + 1);
});

test("a batch rejects duplicate destinations and rolls back only failed rows", async () => {
  const files = [
    targetReservationFile({ id: "ok" }),
    targetReservationFile({ id: "conflict", name: "REPORT.SQL", database: "other" }),
    targetReservationFile({ id: "failed", name: "failed.sql", schema: "s" }),
    targetReservationFile({ id: "taken", name: "existing.sql" }),
    targetReservationFile({ id: "already", name: "existing.sql", ...batchTarget, folderId: undefined, catalog: undefined }),
  ];
  const store = await setupTargetBatch(files);
  apiMock.updateSavedSqlTargets.mockResolvedValueOnce([null, "storage error"]);
  const result = await store.updateFilesExecutionTarget(
    files.map((file) => file.id),
    batchTarget,
  );
  assert.deepEqual(
    result.succeeded.map((file) => file.id),
    ["ok", "already"],
  );
  assert.deepEqual(
    result.updated.map((file) => file.id),
    ["ok"],
  );
  assert.deepEqual(
    result.failures.map((failure) => failure.fileId),
    ["conflict", "failed", "taken"],
  );
  assert.ok(result.failures[0].error instanceof SavedSqlNameConflictError);
  assert.match(String(result.failures[1].error), /storage error/);
  assert.ok(result.failures[2].error instanceof SavedSqlNameConflictError);
  assert.equal(store.getFile("failed")?.schema, "s");
  assert.equal(store.getFile("failed")?.folderId, "folder-1");
  assert.equal(store.getFile("ok")?.folderId, undefined);
  assert.equal((await store.updateFilesExecutionTarget(["failed"], batchTarget)).updated.length, 1);
});

test("a batch copies the database default and never moves it", async () => {
  const file = targetReservationFile({ isDefaultQuery: true });
  const store = await setupTargetBatch([file]);
  const result = await store.updateFilesExecutionTarget([file.id], batchTarget);
  assert.equal(result.updated.length, 1);
  assert.notEqual(result.updated[0].id, file.id);
  assert.equal(result.updated[0].connectionId, "dest");
  assert.equal(store.getFile(file.id)?.connectionId, file.connectionId);
  assert.equal(apiMock.updateSavedSqlTargets.mock.calls.length, 0);
});

test.each([true, false])("a later failed single edit restores the committed target (batch success: %s)", async (success) => {
  const file = targetReservationFile({ folderId: undefined });
  const store = await setupTargetBatch([file]);
  let finish!: (errors: (string | null)[]) => void;
  apiMock.updateSavedSqlTargets.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const batch = store.updateFilesExecutionTarget([file.id], batchTarget);
  await vi.waitFor(() => assert.ok(finish));
  await assert.rejects(store.saveFile({ ...file, id: undefined }), SavedSqlNameConflictError);
  await assert.rejects(store.saveFile({ ...file, ...batchTarget, catalog: undefined, id: undefined }), SavedSqlNameConflictError);
  apiMock.saveSavedSqlFile.mockRejectedValueOnce(new Error("cannot save"));
  const later = store.updateFileExecutionTarget(file.id, targetReservationTarget("last"));
  finish([success ? null : "storage error"]);
  await Promise.all([batch, assert.rejects(later, /cannot save/)]);
  assert.equal(store.getFile(file.id)?.database, success ? batchTarget.database : file.database);
});

test("a queued delete survives a failed batch without recreating the file", async () => {
  const files = [targetReservationFile(), targetReservationFile({ id: "other", name: "other.sql" })];
  const store = await setupTargetBatch(files);
  let fail!: (error: Error) => void;
  apiMock.updateSavedSqlTargets.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const batch = store.updateFilesExecutionTarget(
    files.map((file) => file.id),
    batchTarget,
  );
  await vi.waitFor(() => assert.ok(fail));
  const deletion = store.deleteFile(files[0].id);
  assert.equal(apiMock.deleteSavedSqlFile.mock.calls.length, 0);
  fail(new Error("transaction rolled back"));
  assert.equal((await batch).failures.length, 2);
  await deletion;
  assert.equal(apiMock.deleteSavedSqlFile.mock.calls.length, 1);
  assert.equal(store.getFile(files[0].id), undefined);
  assert.equal(store.getFile("other")?.database, "first");
});

test("undoing a batch deletion restores later files and retries only the conflict", async () => {
  const first = targetReservationFile({ id: "blocked", name: "blocked.sql" });
  const second = targetReservationFile({ id: "restorable", name: "restorable.sql", folderId: "another-folder" });
  const stored = new Map([first, second].map((file) => [file.id, file]));
  const conflict = new Error("The original SQL library folder no longer exists.");
  let folderExists = false;
  apiMock.loadSavedSqlLibrary.mockImplementation(async () => ({ folders: [], files: [...stored.values()] }));
  apiMock.deleteSavedSqlFile.mockImplementation(async (id, snapshot) => {
    const file = stored.get(id);
    stored.delete(id);
    return snapshot ? (file ?? null) : null;
  });
  apiMock.saveSavedSqlFile.mockImplementation(async (file, restore) => {
    assert.equal(restore, true);
    if (file.id === first.id && !folderExists) throw conflict;
    stored.set(file.id, file);
    return file;
  });
  const store = useSavedSqlStore();
  await store.initFromStorage();
  await store.deleteFiles([first.id, second.id]);

  assert.deepEqual(await store.undoFileOperation(), [{ fileName: first.name, error: conflict }]);
  assert.equal(store.getFile(first.id), undefined);
  assert.equal(store.getFile(second.id)?.sql, second.sql);
  assert.equal(store.canUndoFileOperation, true);

  folderExists = true;
  assert.deepEqual(await store.undoFileOperation(), []);
  assert.equal(store.getFile(first.id)?.sql, first.sql);
  assert.equal(store.canUndoFileOperation, false);
  assert.deepEqual(apiMock.saveSavedSqlFile.mock.calls.map(([file]) => file.id), [first.id, second.id, first.id]);
});

test("retrying a failed move restores the original order without moving successful files again", async () => {
  const first = targetReservationFile({ id: "first", name: "first.sql", orderIndex: 0 });
  const second = targetReservationFile({ id: "second", name: "second.sql", orderIndex: 1 });
  const third = targetReservationFile({ id: "third", name: "third.sql", orderIndex: 2 });
  const stored = new Map([first, second, third].map((file) => [file.id, file]));
  const conflict = new Error("The SQL file was moved or deleted in another window.");
  let firstMovedElsewhere = true;
  apiMock.loadSavedSqlLibrary.mockImplementation(async () => ({ folders: [], files: [...stored.values()] }));
  apiMock.saveSavedSqlFile.mockImplementation(async (file) => {
    stored.set(file.id, { ...stored.get(file.id), ...file });
    return file;
  });
  apiMock.restoreSavedSqlFileLocation.mockImplementation(async (id, from, to, orderIndex) => {
    if (id === first.id && firstMovedElsewhere) throw conflict;
    const file = stored.get(id)!;
    assert.equal(file.folderId, from);
    for (const sibling of stored.values()) {
      if (sibling.folderId === to && (sibling.orderIndex ?? 0) >= orderIndex) {
        stored.set(sibling.id, { ...sibling, orderIndex: (sibling.orderIndex ?? 0) + 1 });
      }
    }
    stored.set(id, { ...file, folderId: to, orderIndex });
  });
  const store = useSavedSqlStore();
  await store.initFromStorage();
  await store.moveFilesToFolder([first.id, second.id], "destination");

  assert.deepEqual(await store.undoFileOperation(), [{ fileName: first.name, error: conflict }]);
  assert.deepEqual(store.filesInFolder("folder-1").map((file) => file.id), [second.id, third.id]);
  assert.equal(store.canUndoFileOperation, true);

  firstMovedElsewhere = false;
  assert.deepEqual(await store.undoFileOperation(), []);
  assert.deepEqual(store.filesInFolder("folder-1").map((file) => file.id), [first.id, second.id, third.id]);
  assert.equal(store.canUndoFileOperation, false);
  assert.deepEqual(apiMock.restoreSavedSqlFileLocation.mock.calls.map(([id, , , index]) => [id, index]), [
    [first.id, 0],
    [second.id, 0],
    [first.id, 0],
  ]);
});

test("a no-op batch preserves a default's schema and skips persistence", async () => {
  const file = targetReservationFile({ ...batchTarget, isDefaultQuery: true, folderId: undefined, catalog: undefined, schema: "s" });
  const store = await setupTargetBatch([file]);
  const result = await store.updateFilesExecutionTarget([file.id], batchTarget);
  assert.equal(result.updated.length, 0);
  assert.equal(result.succeeded[0].schema, "s");
  assert.equal(apiMock.updateSavedSqlTargets.mock.calls.length, 0);
  assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
});

test("a stale content load cannot restore the pre-batch target", async () => {
  const file = targetReservationFile({ sqlLoaded: false, sql: "" });
  const store = await setupTargetBatch([file]);
  let finish!: (file: SavedSqlFile) => void;
  apiMock.loadSavedSqlFile.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const read = store.ensureFileContent(file.id);
  await store.updateFilesExecutionTarget([file.id], batchTarget);
  finish({ ...file, sql: "SELECT 2;", sqlLoaded: true });
  const loaded = await read;
  assert.equal(loaded?.sql, "SELECT 2;");
  assert.equal(loaded?.database, batchTarget.database);
  assert.equal(store.getFile(file.id)?.connectionId, batchTarget.connectionId);
});

test("a rename queued during a batch keeps the rolled-back destination", async () => {
  const file = targetReservationFile();
  const store = await setupTargetBatch([file]);
  let finish!: (errors: (string | null)[]) => void;
  apiMock.updateSavedSqlTargets.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const batch = store.updateFilesExecutionTarget([file.id], batchTarget);
  await vi.waitFor(() => assert.ok(finish));
  const rename = store.renameFile(file.id, "renamed.sql");
  finish(["cannot move"]);
  await Promise.all([batch, rename]);
  const [renamed] = apiMock.saveSavedSqlFile.mock.calls[0];
  assert.equal(renamed.name, "renamed.sql");
  assert.equal(renamed.database, file.database);
  assert.equal(renamed.folderId, file.folderId);
});

test("a batch waits for an earlier content save and syncs the directory only once", async () => {
  const files = [targetReservationFile(), targetReservationFile({ id: "other", name: "other.sql" })];
  const store = await setupTargetBatch(files);
  const { useSettingsStore } = await import("@/stores/settingsStore");
  useSettingsStore().desktopSettings.saved_sql_sync_dir = "/mock/saved-sql";
  vi.stubGlobal("__TAURI__", {});
  try {
    let finish!: () => void;
    apiMock.saveSavedSqlFile.mockImplementationOnce(
      (file) =>
        new Promise((resolve) => {
          finish = () => resolve(file);
        }),
    );
    const save = store.saveFile({ ...files[0], sql: "SELECT 2;" });
    await vi.waitFor(() => assert.ok(finish));
    const ids = files.map((file) => file.id);
    const batch = store.updateFilesExecutionTarget(ids, batchTarget);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(apiMock.updateSavedSqlTargets.mock.calls.length, 0);
    finish();
    await Promise.all([save, batch]);
    assert.equal(apiMock.syncSavedSqlDirectory.mock.calls.length, 2);
    assert.equal(store.getFile(files[0].id)?.sql, "SELECT 2;");
    assert.equal(store.getFile(files[0].id)?.database, batchTarget.database);
    await store.updateFilesExecutionTarget(ids, batchTarget);
    assert.equal(apiMock.syncSavedSqlDirectory.mock.calls.length, 2);
  } finally {
    vi.unstubAllGlobals();
  }
});
