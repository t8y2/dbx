// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";
import SqlFileExecutionDialog from "../SqlFileExecutionDialog.vue";
import { INHERIT_DEFAULT_TARGET_OPTION } from "@/lib/sql/sqlFileBatchExecution";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({
  listDatabases: vi.fn(async () => [{ name: "app" }, { name: "other" }]),
  previewSqlFile: async (filePath: string) => ({ filePath, fileName: "query.sql", preview: "SELECT 1" }),
  listSchemas: vi.fn(async () => ["public", "private"]),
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
    executeInNewTabs: boolean;
    resolvedFileTargets: Array<{ database: string; schema?: string }>;
    fileSchemaSelectValue(path: string): string;
    handlePerFileNamespaceChange(path: string, value: string): void;
    handlePerFileSchemaChange(path: string, value: string): void;
    resetState(): void;
    ensurePerTargetSchemasLoaded(id: string, db: string): Promise<void>;
    ensurePerConnectionDatabasesLoaded(id: string): Promise<void>;
    perTargetSchemas: Record<string, string[]>;
    perConnectionDatabases: Record<string, string[]>;
    loadingPerTargetSchemas: Record<string, boolean>;
    loadingPerConnectionDatabases: Record<string, boolean>;
    previews: unknown[];
    loadPreviews(paths: string[], resolveSelectedFileTarget: boolean): Promise<void>;
  };
  const internal = instance.$ as unknown as { setupState: DialogState };
  return internal.setupState;
}

it("does not wait for or apply a previous connection's schemas after switching to MySQL", async () => {
  const lookup = Promise.withResolvers<string[]>();
  vi.mocked(api.listSchemas).mockReturnValueOnce(lookup.promise);
  const state = openDialog({}, "public", ["a.sql"]);
  await vi.waitFor(() => expect(state.loadingSchemas).toBe(true));
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0]!, id: "mysql", name: "MySQL", db_type: "mysql" });
  state.connectionId = "mysql";
  await vi.waitFor(() => expect(state.targetNamespace).toBe(""));
  state.targetNamespace = "other";
  expect(state.loadingSchemas).toBe(false);
  expect(state.canStart).toBe(true);
  lookup.resolve(["public"]);
  await lookup.promise;
  expect(state.schemaOptions).toEqual([]);
  expect(state.targetSchema).toBe("");
  expect(state.canStart).toBe(true);
});

it("ignores late per-file database and schema responses from the previous dialog", async () => {
  const state = openDialog({}, "public", ["a.sql", "b.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0]!, id: "second", name: "Second" });
  const first = Promise.withResolvers<Array<{ name: string }>>();
  const second = Promise.withResolvers<Array<{ name: string }>>();
  const firstSchemas = Promise.withResolvers<string[]>();
  const secondSchemas = Promise.withResolvers<string[]>();
  vi.mocked(api.listDatabases).mockClear().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  vi.mocked(api.listSchemas).mockReturnValueOnce(firstSchemas.promise).mockReturnValueOnce(secondSchemas.promise);
  const load = () => Promise.all([state.ensurePerConnectionDatabasesLoaded("second"), state.ensurePerTargetSchemasLoaded("second", "app")]);
  const stale = load();
  await vi.waitFor(() => expect(api.listDatabases).toHaveBeenCalledTimes(1));
  state.resetState();
  const current = load();
  await vi.waitFor(() => expect(api.listDatabases).toHaveBeenCalledTimes(2));
  first.resolve([{ name: "removed" }]);
  firstSchemas.resolve(["hidden"]);
  await stale;
  const key = "second\0app";
  expect(state.loadingPerConnectionDatabases.second).toBe(true);
  expect(state.loadingPerTargetSchemas[key]).toBe(true);
  expect(state.perConnectionDatabases.second).toBeUndefined();
  expect(state.perTargetSchemas[key]).toBeUndefined();
  second.resolve([{ name: "app" }]);
  secondSchemas.resolve(["public"]);
  await current;
  expect(state.perConnectionDatabases.second).toEqual(["app"]);
  expect(state.perTargetSchemas[key]).toEqual(["public"]);
});

it("keeps a real per-file database named like the inherit option", async () => {
  const name = INHERIT_DEFAULT_TARGET_OPTION;
  vi.mocked(api.listDatabases).mockResolvedValueOnce([{ name: "app" }, { name }]);
  const state = openDialog({}, "public", ["a.sql", "b.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  state.handlePerFileNamespaceChange("a.sql", name);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  expect(state.resolvedFileTargets.map((target) => target.database)).toEqual([name, "app"]);
});

it("distinguishes a real per-file schema from the inherit option and can revert to inheritance", async () => {
  const name = INHERIT_DEFAULT_TARGET_OPTION;
  vi.mocked(api.listSchemas).mockResolvedValueOnce(["public", name, name + "_"]);
  const state = openDialog({}, "public", ["a.sql", "b.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  const inherit = state.fileSchemaSelectValue("a.sql");
  state.handlePerFileSchemaChange("a.sql", name);
  expect(state.resolvedFileTargets.map((target) => target.schema)).toEqual([name, "public"]);
  expect(state.fileSchemaSelectValue("a.sql")).toBe(name);
  expect(state.canStart).toBe(true);
  state.handlePerFileSchemaChange("a.sql", inherit);
  expect(state.resolvedFileTargets[0]!.schema).toBe("public");
});

it.each([false, true])("blocks a hidden dropped schema when executeInNewTabs is %s", async (inTabs) => {
  const state = openDialog({ visible_schemas: { app: ["public"] } }, "private", ["drop.sql"]);
  await vi.waitFor(() => expect(state.schemaOptions).toEqual(["public"]));
  expect(state.previews).toHaveLength(1);
  state.executeInNewTabs = inTabs;
  expect(state.canStart).toBe(false);
  state.targetSchema = "public";
  expect(state.canStart).toBe(true);
});

it.each(["", "sales"])("keeps Spanner schema %j selectable without rendering an empty option", async (schema) => {
  vi.mocked(api.listSchemas).mockResolvedValueOnce(["", "sales"]);
  const state = openDialog({ db_type: "spanner" }, schema, ["drop.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  expect(state.targetSchema).toBe(schema);
  expect(state.namedSchemaOptions).toEqual(["sales"]);
});

it("requires a new choice on a second Oracle connection with the same visible owner", async () => {
  const schemas = vi.mocked(api.listSchemas);
  schemas.mockResolvedValueOnce(["APP"]);
  const state = openDialog({ db_type: "oracle" }, "APP", ["drop.sql"]);
  await vi.waitFor(() => expect(state.canStart).toBe(true));
  const store = useConnectionStore();
  store.connections.push({ ...store.connections[0]!, id: "second", name: "Second" });
  schemas.mockResolvedValueOnce(["APP"]);
  state.connectionId = "second";
  await vi.waitFor(() => expect(state.targetNamespace).toBe(""));
  expect(state.canStart).toBe(false);
});
