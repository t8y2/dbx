// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { rememberExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import type { ConnectionConfig } from "@/types/database";
import SqlFileExecutionDialog from "./SqlFileExecutionDialog.vue";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({
  listDatabases: vi.fn(async () => [{ name: "app" }, { name: "other" }]),
  previewSqlFile: async (filePath: string) => ({ filePath, fileName: "query.sql", preview: "SELECT 1" }),
  listSchemas: async () => ["private"],
  listSchemaInfos: vi.fn(async () => [{ name: "public" }, { name: "private" }, { name: "pg_catalog" }]),
  loadSchemaCache: async () => null,
  saveSchemaCache: vi.fn(),
  saveConnections: vi.fn(),
}));

let app: App;
afterEach(() => app?.unmount());

function openDialog(config: Partial<ConnectionConfig>, prefillSchema?: string, prefillDroppedPaths?: string[]) {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "pg", name: "PG", db_type: "postgres", host: "test.invalid", port: 5432, username: "test", password: "", database: "app", ...config }];
  store.ensureConnected = vi.fn().mockResolvedValue(undefined);
  const prefill = prefillSchema !== undefined ? { prefillConnectionId: "pg", prefillDatabase: "app", prefillSchema } : {};
  app = createApp({ ...SqlFileExecutionDialog, render: () => null }, { open: true, ...prefill, prefillDroppedPaths });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const instance = app.mount(document.createElement("div"));
  type DialogState = {
    connectionId: string;
    databaseOptions: string[];
    schemaOptions: string[];
    namedSchemaOptions: string[];
    targetSchema: string;
    targetNamespace: string;
    loadingSchemas: boolean;
    canStart: boolean;
    previews: unknown[];
    loadPreviews(paths: string[], resolveSelectedFileTarget: boolean): Promise<void>;
  };
  const internal = instance.$ as unknown as { setupState: DialogState };
  return internal.setupState;
}

it("omits a hidden schema even when prefilled and includes an explicitly enabled system schema", async () => {
  const state = openDialog({ schema_visibility: { migrate_legacy: false, databases: { app: { private: false, pg_catalog: true } } } }, "private");
  await vi.waitFor(() => expect(state.schemaOptions).toEqual(["pg_catalog", "public"]));
  expect(state.targetSchema).toBe("");
});

it("keeps a hidden dropped schema blocked even when the database and another schema are visible", async () => {
  const state = openDialog({ schema_visibility: { migrate_legacy: false, databases: { app: { private: false } } } }, "private", ["drop.sql"]);
  await vi.waitFor(() => expect(state.schemaOptions).toEqual(["public"]));
  expect(state.previews).toHaveLength(1);
  expect(state.canStart).toBe(false);
  state.targetSchema = "public";
  expect(state.canStart).toBe(true);
});

it.each(["", "sales"])("keeps Spanner schema %j selectable without rendering an empty option", async (schema) => {
  vi.mocked(api.listSchemaInfos).mockResolvedValueOnce([
    { name: "", comment: null },
    { name: "sales", comment: null },
  ]);
  const state = openDialog({ db_type: "spanner" }, schema, ["drop.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  expect(state.targetSchema).toBe(schema);
  expect(state.namedSchemaOptions).toEqual(["sales"]);
});

it("requires a new choice on a second Oracle connection with the same visible owner", async () => {
  const schemas = vi.mocked(api.listSchemaInfos);
  schemas.mockResolvedValueOnce([{ name: "APP", comment: null }]);
  const state = openDialog({ db_type: "oracle" }, "APP", ["drop.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0]!, id: "second", name: "Second" });
  schemas.mockResolvedValueOnce([{ name: "APP", comment: null }]);
  state.connectionId = "second";
  await vi.waitFor(() => expect(state.targetNamespace).toBe(""));
  expect(state.canStart).toBe(false);
});

it("uses the migrated choices instead of the old allowlist for SQL file execution", async () => {
  const state = openDialog({ visible_schemas: { app: ["private"] }, schema_visibility: { migrate_legacy: true, databases: { app: { private: false, public: true } } } }, "public");
  await vi.waitFor(() => expect(state.schemaOptions).toEqual(["public"]));
  expect(state.targetSchema).toBe("public");
});

it.each([false, true])("does not restore a hidden Oracle owner or substitute a different one (another visible owner: %s)", async (otherVisible) => {
  vi.mocked(api.listSchemaInfos).mockResolvedValueOnce([
    { name: "APP", comment: null },
    { name: "OTHER", comment: null },
  ]);
  const state = openDialog({ db_type: "oracle", default_schema: "APP", schema_visibility: { migrate_legacy: false, databases: { app: { APP: false, OTHER: otherVisible } } } }, "APP");
  await vi.waitFor(() => expect(state.targetNamespace).toBe(""));
});

it.each([
  { visible: true, overlap: false },
  { visible: true, overlap: true },
  { visible: false, overlap: true },
])("revalidates the original Oracle owner when switching back ($visible, $overlap)", async ({ visible, overlap }) => {
  const owners = overlap ? ["APP", "SHARED"] : ["APP"];
  const names = owners.map((name) => ({ name, comment: null }));
  const schemas = vi.mocked(api.listSchemaInfos);
  schemas.mockResolvedValueOnce(names);
  schemas.mockResolvedValueOnce([{ name: "SHARED", comment: null }]);
  const state = openDialog({ db_type: "oracle", schema_visibility: { migrate_legacy: false, databases: { app: { APP: visible } } } }, "APP");
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0], id: "second", name: "Second", default_schema: "SHARED" });
  const expected = visible ? "APP" : "";
  await vi.waitFor(() => expect(state.databaseOptions).toEqual(visible ? owners : ["SHARED"]));
  expect(state.targetNamespace).toBe(expected);
  state.connectionId = "second";
  await vi.waitFor(() => expect(state.targetNamespace).toBe("SHARED"));
  state.connectionId = "pg";
  await vi.waitFor(() => expect(state.targetNamespace).toBe(expected));
});

it("keeps a hidden prefill empty when neither connection has a selection", async () => {
  const schemas = vi.mocked(api.listSchemaInfos);
  schemas.mockResolvedValueOnce([
    { name: "APP", comment: null },
    { name: "SHARED", comment: null },
  ]);
  schemas.mockResolvedValueOnce([
    { name: "FIRST", comment: null },
    { name: "SECOND", comment: null },
  ]);
  const state = openDialog({ db_type: "oracle", schema_visibility: { migrate_legacy: false, databases: { app: { APP: false } } } }, "APP");
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0], id: "second", name: "Second" });
  await vi.waitFor(() => expect(state.databaseOptions).toEqual(["SHARED"]));
  expect(state.targetNamespace).toBe("");
  state.connectionId = "second";
  await vi.waitFor(() => expect(state.databaseOptions).toEqual(["FIRST", "SECOND"]));
  expect(state.targetNamespace).toBe("");
  state.connectionId = "pg";
  await vi.waitFor(() => expect(state.databaseOptions).toEqual(["SHARED"]));
  expect(state.targetNamespace).toBe("");
});

it("rechecks remembered schemas when two SQL files use the same connection and database", async () => {
  const state = openDialog({ schema_visibility: { migrate_legacy: false, databases: { app: { private: false } } } });
  for (const schema of ["public", "private"]) {
    const path = `/reports/${schema}.sql`;
    rememberExternalSqlFileTarget(path, { connectionId: "pg", database: "app", schema });
    await state.loadPreviews([path], true);
    await vi.waitFor(() => expect(state.canStart).toBe(true));
    expect(state.targetSchema).toBe(schema === "public" ? "public" : "");
  }
});

it("waits for the effective choices and ignores a late response after switching databases", async () => {
  let finish!: (schemas: Awaited<ReturnType<typeof api.listSchemaInfos>>) => void;
  vi.mocked(api.listSchemaInfos).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const state = openDialog({}, "private");
  await vi.waitFor(() => expect(state.loadingSchemas).toBe(true));
  state.previews = [{ fileName: "query.sql", filePath: "query.sql", preview: "SELECT 1" }];
  expect(state.canStart).toBe(false);
  state.targetNamespace = "other";
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  finish([{ name: "stale", comment: null }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state.schemaOptions).toEqual(["private", "public"]);
  expect(state.targetSchema).toBe("");
});

it("does not adopt a slow connection's preferred schema on another connection with matching names", async () => {
  let finish!: (names: Awaited<ReturnType<typeof api.listDatabases>>) => void;
  vi.mocked(api.listDatabases).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const state = openDialog({}, "private");
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0]!, id: "other", name: "Other" });
  await vi.waitFor(() => expect(finish).toBeDefined());
  state.connectionId = "other";
  await vi.waitFor(() => expect(state.schemaOptions).toContain("private"));
  finish([{ name: "app" }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(state.targetNamespace).toBe("app");
  expect(state.targetSchema).toBe("");
});

it("discards a preferred schema if the original database is unavailable", async () => {
  vi.mocked(api.listDatabases).mockResolvedValueOnce([{ name: "other" }]);
  const state = openDialog({}, "private");
  await vi.waitFor(() => expect(state.schemaOptions).toContain("private"));
  expect(state.targetNamespace).toBe("other");
  expect(state.targetSchema).toBe("");
});

it("keeps connection directives blocked after schema selection finishes", async () => {
  const state = openDialog({}, "private");
  await vi.waitFor(() => expect(state.targetSchema).toBe("private"));
  state.previews = [{ fileName: "query.sql", filePath: "query.sql", preview: "SELECT 1" }];
  expect(state.canStart).toBe(true);
  state.previews = [{ fileName: "query.sql", filePath: "query.sql", preview: "-- @dbx connection=PG\nSELECT 1" }];
  expect(state.canStart).toBe(false);
});
