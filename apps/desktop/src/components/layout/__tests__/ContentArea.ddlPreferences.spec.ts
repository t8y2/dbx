// @vitest-environment happy-dom

import { createApp, h, nextTick, shallowRef, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

const mocks = vi.hoisted(() => ({ load: vi.fn(), format: vi.fn() }));
vi.mock("@/lib/metadata/objectDdlCache", () => ({ loadObjectDdl: mocks.load, invalidateObjectDdlCache: vi.fn() }));
vi.mock("@/lib/sql/ddlDisplay", async (original) => ({ ...(await original<object>()), formatDdlForDisplay: mocks.format }));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/components/grid/DataGrid.vue", () => ({ __esModule: true, default: { render: () => null } }));
import ContentArea from "../ContentArea.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

const ddl = 'CREATE  TABLE "Owner"."First" ("ID" NUMBER) PCTFREE 20 TABLESPACE "USERS";';
const apps: App[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockReset().mockResolvedValue({ ddl });
  mocks.format.mockReset().mockImplementation(async (sql: string) => sql);
  window.localStorage.clear();
  setActivePinia(createPinia());
});
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  window.localStorage.clear();
});
async function mountViewer(type: "oracle" | "oceanbase-oracle" | "postgres" = "oracle", separateIndexes = false, schema = "Owner", explicitOwner?: string, displayMode?: "formatted" | "original") {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connection = { id: `${type}-viewer`, name: type, db_type: type, host: "localhost", port: 1, username: "test", password: "" } as ConnectionConfig;
  useConnectionStore().connections = [connection];
  const store = useQueryStore();
  const settings = useSettingsStore();
  settings.editorSettings.separateDdlIndexes = separateIndexes;
  if (displayMode) settings.updateEditorSettings({ ddlDisplayMode: displayMode });
  const id = store.createTab(connection.id, "service", "DDL", "query", schema, "", undefined, { forceNew: true, sourceView: true });
  const tab = store.tabs.find((tab) => tab.id === id)!;
  tab.ddlViewer = {
    schema,
    explicitOwner,
    tableName: "First",
    formatDialect: type === "postgres" ? "postgresql" : "plsql",
    ...(displayMode ? { displayMode } : {}),
    preferences: {
      includeDdlStorage: settings.editorSettings.includeDdlStorage,
      compactDdlSql: settings.editorSettings.compactDdlSql,
      separateDdlIndexes: separateIndexes,
      includeDdlSchema: settings.editorSettings.includeDdlSchema,
    },
  };
  const activeTab = shallowRef(tab);
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp({ render: () => h(ContentArea, { activeTab: activeTab.value, activeConnection: connection, activeOutputView: "result", executableSql: "", formatSqlRequest: null, compressSqlRequest: null, selectedSql: "", cursorPos: 0, blockDangerousRedisCommands: false }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(container);
  apps.push(app);
  await vi.waitFor(() => expect(mocks.load).toHaveBeenCalled());
  return { tab, store, settings, container, activeTab };
}
function toggle(container: HTMLElement, option: string) {
  const button = container.querySelector<HTMLButtonElement>(`button[id$="-${option}"]`);
  expect(button).not.toBeNull();
  expect(button!.disabled).toBe(false);
  button!.click();
}

it.each(["oracle", "oceanbase-oracle"] as const)("preserves %s explicit service-name owner on initial load and refresh", async (type) => {
  const { tab, store } = await mountViewer(type, true, "service", "service");
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  expect(mocks.load.mock.calls[0][0]).toMatchObject({ schema: "service", explicitOwner: "service", separateIndexes: true });
  tab.ddlLoad = { startedAt: Date.now() };
  await store.loadDdlViewerTab(tab.id, true);
  expect(mocks.load.mock.lastCall?.[0]).toMatchObject({ schema: "service", explicitOwner: "service", separateIndexes: true });
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("loads a restored viewer from its own switches, not the editor defaults (#16698)", async () => {
  const pending = deferred<{ ddl: string }>();
  mocks.load.mockReturnValueOnce(pending.promise);
  const { tab } = await mountViewer("oracle", false);
  tab.ddlViewer!.preferences = { compactDdlSql: true, includeDdlStorage: false, separateDdlIndexes: true };
  tab.ddlViewer!.displaySource = undefined;
  tab.ddlLoad = undefined;
  await nextTick();
  await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  expect(mocks.load.mock.calls[1][0]).toMatchObject({ tableName: "First", separateIndexes: true });
  pending.resolve({ ddl });
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
});

it.each(["oracle", "oceanbase-oracle"] as const)("re-renders %s read-only DDL from its baseline without re-querying", async (type) => {
  const { tab, container } = await mountViewer(type);
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  expect(tab.sql).not.toContain("PCTFREE");
  expect(tab.sql).toContain("CREATE TABLE");
  expect(tab.ddlViewer!.displaySource).toBe(ddl);
  toggle(container, "includeDdlStorage");
  await nextTick();
  expect(tab.sql).toContain('PCTFREE 20 TABLESPACE "USERS"');
  toggle(container, "compactDdlSql");
  await nextTick();
  expect(tab.sql).toBe(ddl);
  expect(tab.originalSql).toBe(tab.sql);
  toggle(container, "includeDdlSchema");
  await nextTick();
  expect(tab.sql).toBe('CREATE  TABLE "First" ("ID" NUMBER) PCTFREE 20 TABLESPACE "USERS";');
  toggle(container, "includeDdlSchema");
  await nextTick();
  expect(tab.sql).toBe(ddl);
  expect(mocks.load).toHaveBeenCalledOnce();
});

it("toggles PostgreSQL schema qualifiers in read-only DDL tabs without re-querying or mutating global defaults (#15020)", async () => {
  mocks.load.mockResolvedValueOnce({ ddl: 'CREATE TABLE "app"."users" ("id" bigint);\nCREATE INDEX "idx_users_id" ON "app"."users" ("id");' });
  const { tab, settings, container } = await mountViewer("postgres", false, "app");
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  expect(tab.sql).toContain('CREATE TABLE "app"."users"');
  expect(tab.sql).toContain('CREATE INDEX "idx_users_id" ON "app"."users"');
  toggle(container, "includeDdlSchema");
  await nextTick();
  expect(tab.sql).toContain('CREATE TABLE "users"');
  expect(tab.sql).toContain('CREATE INDEX "idx_users_id" ON "users"');
  expect(settings.editorSettings.includeDdlSchema).toBe(true);
  toggle(container, "includeDdlSchema");
  await nextTick();
  expect(tab.sql).toContain('CREATE TABLE "app"."users"');
  expect(tab.sql).toContain('CREATE INDEX "idx_users_id" ON "app"."users"');
  expect(mocks.load).toHaveBeenCalledOnce();
});

it("reloads the same read-only tab for independent indexes and ignores the superseded result", async () => {
  const old = deferred<{ ddl: string }>();
  mocks.load.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ddl: 'CREATE TABLE "First" (id NUMBER);\nCREATE INDEX current_index ON "First"(id);' });
  const { tab, container } = await mountViewer();
  toggle(container, "separateDdlIndexes");
  await vi.waitFor(() => expect(tab.sql).toContain("current_index"));
  expect(mocks.load.mock.calls[1][0]).toMatchObject({ connectionId: tab.connectionId, database: "service", schema: "Owner", tableName: "First", separateIndexes: true });
  old.resolve({ ddl: "STALE" });
  await nextTick();
  await nextTick();
  expect(tab.sql).not.toContain("STALE");
  expect(tab.ddlViewer!.separateIndexes).toBe(true);
});

it("keeps the DDL option controls available after a failed independent-index reload", async () => {
  const { tab, container } = await mountViewer();
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  mocks.load.mockRejectedValueOnce(new Error("index metadata unavailable")).mockResolvedValueOnce({ ddl });
  toggle(container, "separateDdlIndexes");
  await vi.waitFor(() => expect(tab.ddlLoad?.error).toBe("index metadata unavailable"));
  toggle(container, "separateDdlIndexes");
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  expect(tab.sql).toContain("CREATE TABLE");
  expect(tab.ddlViewer!.separateIndexes).toBe(false);
});

it("returns to the loaded baseline when independent indexes are switched back off during loading", async () => {
  const { tab, container } = await mountViewer();
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  const pending = deferred<{ ddl: string }>();
  mocks.load.mockReturnValueOnce(pending.promise);
  toggle(container, "separateDdlIndexes");
  await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  toggle(container, "separateDdlIndexes");
  await nextTick();
  expect(tab.ddlLoad).toBeUndefined();
  expect(tab.sql).toContain("CREATE TABLE");
  pending.resolve({ ddl: "STALE INDEX RESULT" });
  await nextTick();
  await nextTick();
  expect(tab.sql).not.toContain("STALE");
  expect(tab.ddlViewer!.separateIndexes).toBe(false);
  expect(mocks.load).toHaveBeenCalledTimes(2);
});

it.each([
  { type: "oracle", initial: false, fail: false },
  { type: "oracle", initial: true, fail: true },
  { type: "oceanbase-oracle", initial: true, fail: false },
  { type: "oceanbase-oracle", initial: false, fail: true },
] as const)("reconciles a pending $type viewer (initial=$initial, failure=$fail) after its own switches change while the tab is inactive", async ({ type, initial, fail }) => {
  const pending = deferred<{ ddl: string }>();
  const corrected = deferred<{ ddl: string }>();
  mocks.load.mockReturnValueOnce(pending.promise).mockReturnValueOnce(corrected.promise);
  const { tab, store, activeTab } = await mountViewer(type, initial);
  const otherId = store.createTab(tab.connectionId!, "service", "Other", "query", "Owner", "", undefined, { forceNew: true });
  activeTab.value = store.tabs.find((candidate) => candidate.id === otherId)!;
  await nextTick();
  tab.ddlViewer!.preferences = { ...tab.ddlViewer!.preferences!, separateDdlIndexes: !initial };
  await nextTick();
  activeTab.value = tab;
  await nextTick();
  if (fail) pending.reject(new Error("STALE FAILURE"));
  else pending.resolve({ ddl: "STALE INLINE DDL" });
  await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  expect(tab.sql).not.toContain("STALE");
  expect(tab.ddlLoad).toBeDefined();
  expect(tab.ddlLoad?.error).toBeUndefined();
  expect(mocks.load.mock.calls[1][0].separateIndexes).toBe(!initial);
  corrected.resolve({ ddl: "CREATE TABLE CURRENT_TABLE (id NUMBER); CREATE INDEX CURRENT_INDEX ON CURRENT_TABLE(id);" });
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  expect(tab.ddlViewer!.separateIndexes).toBe(!initial);
  expect(tab.sql).toContain("CURRENT_INDEX");
  expect(tab.originalSql).toBe(tab.sql);
});

it("rechecks preferences after asynchronous formatting before publishing", async () => {
  const formatting = deferred<string>();
  mocks.format.mockReturnValueOnce(formatting.promise);
  const { tab, store, activeTab } = await mountViewer();
  await vi.waitFor(() => expect(mocks.format).toHaveBeenCalledOnce());
  const otherId = store.createTab(tab.connectionId!, "service", "Other", "query", "Owner", "", undefined, { forceNew: true });
  activeTab.value = store.tabs.find((candidate) => candidate.id === otherId)!;
  await nextTick();
  tab.ddlViewer!.preferences = { ...tab.ddlViewer!.preferences!, separateDdlIndexes: true };
  await nextTick();
  formatting.resolve("STALE FORMATTED DDL");
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  expect(mocks.load).toHaveBeenCalledTimes(2);
  expect(tab.sql).not.toContain("STALE");
  expect(tab.ddlViewer!.separateIndexes).toBe(true);
});

it.each(["close", "replace"] as const)("does not publish a corrected request after %s", async (action) => {
  const first = deferred<{ ddl: string }>();
  const corrected = deferred<{ ddl: string }>();
  const replacement = deferred<{ ddl: string }>();
  mocks.load.mockReturnValueOnce(first.promise).mockReturnValueOnce(corrected.promise).mockReturnValueOnce(replacement.promise);
  const { tab, store, activeTab } = await mountViewer();
  const otherId = store.createTab(tab.connectionId!, "service", "Other", "query", "Owner", "", undefined, { forceNew: true });
  activeTab.value = store.tabs.find((candidate) => candidate.id === otherId)!;
  await nextTick();
  tab.ddlViewer!.preferences = { ...tab.ddlViewer!.preferences!, separateDdlIndexes: true };
  await nextTick();
  first.resolve({ ddl: "STALE FIRST" });
  await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(2));
  let pending;
  if (action === "close") store.closeTab(tab.id, { force: true });
  else {
    tab.ddlLoad = { startedAt: Date.now() };
    pending = tab.ddlLoad;
    void store.loadDdlViewerTab(tab.id);
    await vi.waitFor(() => expect(mocks.load).toHaveBeenCalledTimes(3));
  }
  corrected.resolve({ ddl: "STALE CORRECTED" });
  await nextTick();
  await nextTick();
  expect(tab.sql).not.toContain("STALE");
  if (action === "close") expect(store.tabs.some((candidate) => candidate.id === tab.id)).toBe(false);
  else {
    expect(tab.ddlLoad).toBe(pending);
    replacement.resolve({ ddl: "CREATE TABLE REPLACEMENT (ID NUMBER);" });
    await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
    expect(tab.sql).toContain("REPLACEMENT");
  }
});

async function mountMysqlViewer(defaultDisplayMode: "formatted" | "original") {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connection = { id: "mysql-viewer", name: "MySQL", db_type: "mysql", host: "localhost", port: 3306, username: "root", password: "" } as ConnectionConfig;
  useConnectionStore().connections = [connection];
  const store = useQueryStore();
  const settings = useSettingsStore();
  settings.updateEditorSettings({ ddlDisplayMode: defaultDisplayMode });
  const id = store.createTab(connection.id, "app", "DDL - users", "query", undefined, "", undefined, { forceNew: true, sourceView: true });
  const tab = store.tabs.find((candidate) => candidate.id === id)!;
  tab.ddlViewer = {
    schema: "app",
    tableName: "users",
    formatDialect: "mysql",
    displayMode: defaultDisplayMode,
    preferences: {
      includeDdlStorage: settings.editorSettings.includeDdlStorage,
      compactDdlSql: settings.editorSettings.compactDdlSql,
      separateDdlIndexes: settings.editorSettings.separateDdlIndexes,
      includeDdlSchema: settings.editorSettings.includeDdlSchema,
    },
  };
  tab.ddlLoad = { startedAt: Date.now() };
  void store.loadDdlViewerTab(tab.id);
  const activeTab = shallowRef(tab);
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp({
    render: () =>
      h(ContentArea, {
        activeTab: activeTab.value,
        activeConnection: connection,
        activeOutputView: "result",
        executableSql: "",
        hasExecutableSql: false,
        formatSqlRequest: null,
        compressSqlRequest: null,
        keywordCaseRequest: null,
        selectedSql: "",
        cursorPos: 0,
        blockDangerousRedisCommands: false,
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(container);
  apps.push(app);
  await vi.waitFor(() => expect(tab.ddlLoad).toBeUndefined());
  return { tab, store, settings, container, activeTab, connection };
}

it("toggles raw and formatted DDL in new tab mode with lazy formatting and zero extra DB queries (#16751)", async () => {
  const rawDdl = "CREATE TABLE `users` (`id` int NOT NULL, `name` varchar(64));";
  const formattedDdl = "CREATE TABLE `users` (\n  `id` INT NOT NULL,\n  `name` VARCHAR(64)\n);";
  mocks.load.mockResolvedValue({ ddl: rawDdl });
  mocks.format.mockResolvedValue(formattedDdl);

  const { tab, settings, container } = await mountMysqlViewer("original");
  expect(tab.sql).toBe(rawDdl);
  expect(tab.ddlViewer?.displayMode).toBe("original");
  expect(mocks.load).toHaveBeenCalledTimes(1);
  expect(mocks.format).not.toHaveBeenCalled();

  const formattedBtn = container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="formatted"]');
  const originalBtn = container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="original"]');
  expect(formattedBtn).not.toBeNull();
  expect(originalBtn).not.toBeNull();
  expect(originalBtn!.getAttribute("aria-pressed")).toBe("true");
  expect(formattedBtn!.getAttribute("aria-pressed")).toBe("false");

  formattedBtn!.click();
  await vi.waitFor(() => expect(tab.sql).toBe(formattedDdl));
  expect(tab.ddlViewer?.displayMode).toBe("formatted");
  expect(tab.originalSql).toBe(formattedDdl);
  expect(mocks.load).toHaveBeenCalledTimes(1);
  expect(mocks.format).toHaveBeenCalledTimes(1);
  // Toggling inside a DDL tab stays strictly local and never writes back to global settings.
  expect(settings.editorSettings.ddlDisplayMode).toBe("original");

  originalBtn!.click();
  await nextTick();
  expect(tab.sql).toBe(rawDdl);
  expect(tab.ddlViewer?.displayMode).toBe("original");
  expect(mocks.load).toHaveBeenCalledTimes(1);
  expect(mocks.format).toHaveBeenCalledTimes(1);

  formattedBtn!.click();
  await nextTick();
  expect(tab.sql).toBe(formattedDdl);
  expect(tab.ddlViewer?.displayMode).toBe("formatted");
  expect(mocks.load).toHaveBeenCalledTimes(1);
  expect(mocks.format).toHaveBeenCalledTimes(1);
  expect(settings.editorSettings.ddlDisplayMode).toBe("original");
});

it("keeps raw/formatted toggle isolated across multiple DDL tabs (#16751)", async () => {
  const rawDdl = "CREATE TABLE `orders` (`id` int);";
  const formattedDdl = "CREATE TABLE `orders` (\n  `id` INT\n);";
  mocks.load.mockResolvedValue({ ddl: rawDdl });
  mocks.format.mockResolvedValue(formattedDdl);

  const { tab: firstTab, store, settings, container, activeTab, connection } = await mountMysqlViewer("formatted");
  expect(firstTab.sql).toBe(formattedDdl);

  const secondId = store.createTab(connection.id, "app", "DDL - items", "query", undefined, "", undefined, { forceNew: true, sourceView: true });
  const secondTab = store.tabs.find((candidate) => candidate.id === secondId)!;
  secondTab.ddlViewer = { schema: "app", tableName: "items", formatDialect: "mysql", displayMode: "formatted" };
  secondTab.ddlLoad = { startedAt: Date.now() };
  await store.loadDdlViewerTab(secondId);

  container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="original"]')!.click();
  await nextTick();

  expect(firstTab.ddlViewer?.displayMode).toBe("original");
  expect(firstTab.sql).toBe(rawDdl);
  expect(secondTab.ddlViewer?.displayMode).toBe("formatted");
  expect(secondTab.sql).toBe(formattedDdl);
  expect(settings.editorSettings.ddlDisplayMode).toBe("formatted");

  activeTab.value = secondTab;
  await nextTick();
  expect(container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="formatted"]')?.getAttribute("aria-pressed")).toBe("true");
});

it("ignores a stale lazy format result when the tab refreshes before formatting finishes (#16751)", async () => {
  const rawV1 = "CREATE TABLE `t` (`id` int);";
  const rawV2 = "CREATE TABLE `t` (`id` bigint);";
  const staleFormat = deferred<string>();
  mocks.load.mockResolvedValueOnce({ ddl: rawV1 }).mockResolvedValueOnce({ ddl: rawV2 });
  mocks.format.mockReturnValueOnce(staleFormat.promise);

  const { tab, store, container } = await mountMysqlViewer("original");
  expect(tab.sql).toBe(rawV1);

  container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="formatted"]')!.click();
  await vi.waitFor(() => expect(mocks.format).toHaveBeenCalledTimes(1));

  tab.ddlLoad = { startedAt: Date.now() };
  await store.loadDdlViewerTab(tab.id, true);
  expect(tab.sql).toBe(rawV2);

  staleFormat.resolve("STALE FORMATTED V1");
  await nextTick();
  await nextTick();
  expect(tab.sql).toBe(rawV2);
  expect(tab.ddlViewer?.displayMode).toBe("original");
  expect(tab.ddlViewer?.formattedSource).toBeUndefined();
});

it("hydrates a restored DDL tab cache-first when toggling display mode without cached sources (#16751)", async () => {
  const rawDdl = "CREATE TABLE `restored` (`id` int);";
  const formattedDdl = "CREATE TABLE `restored` (\n  `id` INT\n);";
  mocks.load.mockResolvedValue({ ddl: rawDdl });
  mocks.format.mockResolvedValue(formattedDdl);

  const { tab, container } = await mountMysqlViewer("formatted");
  tab.ddlViewer!.originalSource = undefined;
  tab.ddlViewer!.formattedSource = undefined;
  mocks.load.mockClear();

  container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="original"]')!.click();
  await vi.waitFor(() => expect(tab.sql).toBe(rawDdl));
  expect(tab.ddlViewer?.displayMode).toBe("original");
  expect(mocks.load).toHaveBeenCalledTimes(1);
  expect(mocks.load.mock.calls[0][1]).toEqual({ force: false });
});

it("preserves Oracle schema qualifiers and local include-schema toggle across raw/formatted switches (#15020, #16751)", async () => {
  const rawDdl = 'CREATE TABLE "EMP" ("ID" NUMBER);';
  const formattedDdl = 'CREATE TABLE "EMP" (\n  "ID" NUMBER\n);';
  mocks.load.mockResolvedValue({ ddl: rawDdl });
  mocks.format.mockResolvedValue(formattedDdl);

  const { tab, settings, container } = await mountViewer("oracle", false, "SCOTT", "SCOTT", "original");
  const formattedBtn = container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="formatted"]')!;
  const originalBtn = container.querySelector<HTMLButtonElement>('button[data-ddl-display-mode="original"]')!;
  await vi.waitFor(() => expect(formattedBtn.disabled).toBe(false));
  expect(tab.ddlViewer?.displayMode).toBe("original");
  expect(tab.sql).toBe('CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER);');
  expect(mocks.format).not.toHaveBeenCalled();

  formattedBtn.click();
  await vi.waitFor(() => expect(tab.ddlViewer?.displayMode).toBe("formatted"));
  expect(tab.sql).toBe('CREATE TABLE "SCOTT"."EMP" (\n  "ID" NUMBER\n);');
  expect(mocks.format).toHaveBeenCalledTimes(1);
  expect(mocks.format.mock.calls[0][1]).toMatchObject({ schema: "SCOTT", includeDatabaseName: true });

  toggle(container, "includeDdlSchema");
  await nextTick();
  expect(tab.sql).toBe('CREATE TABLE "EMP" (\n  "ID" NUMBER\n);');

  originalBtn.click();
  await nextTick();
  expect(tab.ddlViewer?.displayMode).toBe("original");
  expect(tab.sql).toBe('CREATE TABLE "EMP" ("ID" NUMBER);');

  toggle(container, "includeDdlSchema");
  await nextTick();
  expect(tab.sql).toBe('CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER);');
  expect(mocks.load).toHaveBeenCalledTimes(1);
  expect(mocks.format).toHaveBeenCalledTimes(1);
  expect(settings.editorSettings.ddlDisplayMode).toBe("original");
  expect(settings.editorSettings.includeDdlSchema).toBe(true);
});
