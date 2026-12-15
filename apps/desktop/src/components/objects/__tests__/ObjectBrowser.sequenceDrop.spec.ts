// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectBrowser from "../ObjectBrowser.vue";
import { TooltipProvider } from "@/components/ui/tooltip";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useToast } from "@/composables/useToast";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import { invalidateObjectMetadataCache } from "@/lib/metadata/objectMetadataCache";
import type { ConnectionConfig, ObjectInfo } from "@/types/database";

const rpc = vi.hoisted(() => ({
  listObjects: vi.fn(),
  listSchemas: vi.fn(),
  getObjectSource: vi.fn(),
  executeQuery: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  buildDropObjectSql: vi.fn(),
  buildDropTableSql: vi.fn(),
  listForeignKeys: vi.fn(async () => []),
  listPlugins: vi.fn(async () => []),
  listInstalledAgents: vi.fn(async () => []),
  loadSchemaCache: vi.fn(async () => null),
  saveSchemaCache: vi.fn(async () => undefined),
  saveSchemaCacheBatch: vi.fn(async () => undefined),
  deleteSchemaCachePrefix: vi.fn(async () => undefined),
  listObjectStatistics: vi.fn(async () => []),
  checkConnectionHealth: vi.fn(async () => undefined),
  saveOpenTabsState: vi.fn(async () => undefined),
  saveHistory: vi.fn(async () => undefined),
  cancelQuery: vi.fn(async () => true),
}));

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  ...rpc,
}));

const owner = "App.Owner";
const seqOne = 'Seq"One';
const seqTwo = "SEQ_TWO";
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const dropSequenceSql = (schema: string, name: string) => `DROP SEQUENCE ${quote(schema)}.${quote(name)};`;

let app: App | undefined;
let liveObjects: ObjectInfo[] = [];

function createConnection(kind: "oracle" | "oceanbase-oracle" | "oracle-jdbc" | "postgres", overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  if (kind === "oracle-jdbc") {
    return {
      id: `seq-browser-${kind}`,
      name: "Oracle JDBC",
      db_type: "jdbc",
      driver_profile: "oracle",
      database_info: { productName: "Oracle" },
      database: "ORCL",
      username: owner,
      ...overrides,
    } as ConnectionConfig;
  }
  return {
    id: `seq-browser-${kind}`,
    name: `Sequence ${kind}`,
    db_type: kind,
    database: kind === "postgres" ? "appdb" : "ORCL",
    username: owner,
    ...overrides,
  } as ConnectionConfig;
}

async function mountSequenceBrowser(connection: ConnectionConfig, schema = owner) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  const refreshTree = vi.spyOn(store, "refreshObjectListTreeNode").mockResolvedValue(undefined);
  const host = document.createElement("div");
  document.body.append(host);
  app = createApp({
    render: () => h(TooltipProvider, {}, { default: () => h(ObjectBrowser, { connection, database: connection.database || "ORCL", schema, selectedObjectFilter: "sequences" }) }),
  });
  app.use(pinia);
  app.use(i18n);
  app.component("LightTooltip", LightTooltip);
  app.mount(host);
  const firstExpectedTitle = liveObjects[0]?.name.trim() ?? seqOne;
  await vi.waitFor(() => expect([...host.querySelectorAll<HTMLElement>("[title]")].some((el) => el.title === firstExpectedTitle)).toBe(true));
  return { host, store, refreshTree };
}

function visibleRowByTitle(host: HTMLElement, title: string): HTMLElement {
  const label = [...host.querySelectorAll<HTMLElement>("[title]")].find((el) => el.title === title && el.closest<HTMLElement>(".vue-recycle-scroller__item-view")?.style.visibility !== "hidden");
  expect(label).toBeDefined();
  return label!.closest<HTMLElement>(".grid")!;
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  useToast().message.value = "";
  invalidateObjectBrowserRowsCache({});
  await invalidateObjectMetadataCache({});
  i18n.global.locale.value = "en";
  liveObjects = [
    { name: seqOne, schema: owner, object_type: "SEQUENCE" },
    { name: seqTwo, schema: owner, object_type: "SEQUENCE" },
  ];
  rpc.listSchemas.mockResolvedValue([owner]);
  rpc.listObjects.mockImplementation(async () => liveObjects.map((item) => ({ ...item })));
  rpc.getObjectSource.mockImplementation(async (_id, _db, schema, name) => ({
    name,
    schema,
    object_type: "SEQUENCE",
    source: `CREATE SEQUENCE ${quote(schema)}.${quote(name)} START WITH 1;`,
    editable: false,
  }));
  rpc.buildDropObjectSql.mockImplementation(async (input) => `DROP ${input.objectType.replaceAll("_", " ")} ${quote(input.schema)}.${quote(input.name)};`);
  rpc.executeQuery.mockImplementation(async (_id, _db, sql: string) => {
    liveObjects = liveObjects.filter((item) => dropSequenceSql(item.schema || owner, item.name) !== sql);
    return { columns: [], rows: [], affected_rows: 0 };
  });
  rpc.executeMultiWithProgress.mockImplementation(async (_id, _db, sql: string) => {
    const statements = sql
      .split(";")
      .map((item) => item.trim())
      .filter(Boolean);
    liveObjects = liveObjects.filter((item) => !statements.includes(dropSequenceSql(item.schema || owner, item.name).slice(0, -1)));
    return statements.map((_, statement_index) => ({ statement_index, columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 }));
  });
});

afterEach(() => {
  useProductionSafetyStore().cancel();
  app?.unmount();
  app = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("ObjectBrowser sequence right-click single and batch drop", () => {
  it.each(["oracle", "oceanbase-oracle", "oracle-jdbc"] as const)("drops a single sequence from the right-click menu (%s) and closes its open source panel", async (kind) => {
    const connection = createConnection(kind);
    const { host, refreshTree } = await mountSequenceBrowser(connection);

    // Open the sequence source panel first to verify dropping closes it cleanly.
    visibleRowByTitle(host, seqOne).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await vi.waitFor(() => expect(host.querySelector("[data-object-details]")).not.toBeNull());

    visibleRowByTitle(host, seqOne).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    const dropButton = () => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((btn) => btn.textContent?.trim() === i18n.global.t("menuCustomization.objectActions.sequence.delete"));
    await vi.waitFor(() => expect(dropButton()).toBeDefined());
    dropButton()!.click();

    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    await vi.waitFor(() => expect(dialog()?.textContent).toContain(dropSequenceSql(owner, seqOne)));
    expect(dialog()!.textContent).toContain(i18n.global.t("contextMenu.confirmDropObjectTitle"));
    expect(dialog()!.textContent).toContain(i18n.global.t("contextMenu.confirmDropObjectMessage", { name: seqOne }));
    expect(dialog()!.textContent).not.toContain(i18n.global.t("contextMenu.confirmDropTableTitle"));
    expect(dialog()!.textContent).not.toContain(i18n.global.t("contextMenu.dropTableCascade"));

    const confirm = [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === i18n.global.t("dangerDialog.deleteConfirm"))!;
    confirm.click();

    await vi.waitFor(() => expect(rpc.executeQuery).toHaveBeenCalledWith(connection.id, "ORCL", dropSequenceSql(owner, seqOne)));
    await vi.waitFor(() => expect([...host.querySelectorAll<HTMLElement>("[title]")].some((el) => el.title === seqOne)).toBe(false));
    expect(host.querySelector("[data-object-details]")).toBeNull();
    expect(useToast().message.value).toBe(i18n.global.t("contextMenu.dropTableChildObjectSuccess", { name: seqOne }));
    await vi.waitFor(() => expect(refreshTree).toHaveBeenCalledWith(connection.id, "ORCL", owner));
  });

  it("aborts single sequence drop cleanly when the production safety guard is cancelled", async () => {
    const connection = createConnection("oracle", { is_production: true });
    const { host, refreshTree } = await mountSequenceBrowser(connection);

    visibleRowByTitle(host, seqOne).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    const dropButton = () => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((btn) => btn.textContent?.trim() === i18n.global.t("menuCustomization.objectActions.sequence.delete"));
    await vi.waitFor(() => expect(dropButton()).toBeDefined());
    dropButton()!.click();

    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    await vi.waitFor(() => expect(dialog()?.textContent).toContain(dropSequenceSql(owner, seqOne)));
    const confirm = [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === i18n.global.t("dangerDialog.deleteConfirm"))!;
    confirm.click();

    const production = useProductionSafetyStore();
    await vi.waitFor(() => expect(production.pending?.sql).toBe(dropSequenceSql(owner, seqOne)));
    production.cancel();
    await nextTick();

    expect(rpc.executeQuery).not.toHaveBeenCalled();
    expect(refreshTree).not.toHaveBeenCalled();
    expect([...host.querySelectorAll<HTMLElement>("[title]")].some((el) => el.title === seqOne)).toBe(true);
  });

  it("switches right-click action to batch drop for multi-selected Oracle sequences and drops all selected rows", async () => {
    const connection = createConnection("oracle");
    const { host, refreshTree } = await mountSequenceBrowser(connection);

    visibleRowByTitle(host, seqOne).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
    visibleRowByTitle(host, seqTwo).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
    await nextTick();

    visibleRowByTitle(host, seqOne).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    const batchLabel = i18n.global.t("contextMenu.batchDrop", { count: 2 });
    const menuButtons = () => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")];
    await vi.waitFor(() => expect(menuButtons().some((btn) => btn.textContent?.trim() === batchLabel)).toBe(true));
    expect(menuButtons().some((btn) => btn.textContent?.trim() === i18n.global.t("menuCustomization.objectActions.sequence.delete"))).toBe(false);
    menuButtons()
      .find((btn) => btn.textContent?.trim() === batchLabel)!
      .click();

    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    await vi.waitFor(() => expect(dialog()?.textContent).toContain(dropSequenceSql(owner, seqOne)));
    expect(dialog()!.textContent).toContain(dropSequenceSql(owner, seqTwo));
    expect(dialog()!.textContent).toContain(i18n.global.t("contextMenu.confirmBatchDropTitle"));
    expect(dialog()!.textContent).not.toContain(i18n.global.t("contextMenu.dropTableCascade"));

    const confirm = [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === i18n.global.t("objects.dropSelected"))!;
    await vi.waitFor(() => expect(confirm.disabled).toBe(false));
    confirm.click();

    await vi.waitFor(() => expect(rpc.executeMultiWithProgress).toHaveBeenCalledOnce());
    const executedSql = rpc.executeMultiWithProgress.mock.calls[0]![2] as string;
    expect(executedSql).toContain(dropSequenceSql(owner, seqOne));
    expect(executedSql).toContain(dropSequenceSql(owner, seqTwo));
    await vi.waitFor(() => expect(liveObjects).toHaveLength(0));
    expect(useToast().message.value).toBe(i18n.global.t("contextMenu.batchDropSuccess", { count: 2 }));
    expect(refreshTree).toHaveBeenCalledWith(connection.id, "ORCL", owner);
  });

  it("preserves exact PostgreSQL sequence identity when building drop SQL from ObjectBrowser", async () => {
    const exactSchema = " Exact Schema ";
    const exactName = ' seq"exact ';
    liveObjects = [{ name: exactName, schema: exactSchema, object_type: "SEQUENCE" }];
    rpc.listSchemas.mockResolvedValue(["public", exactSchema]);
    const connection = createConnection("postgres");
    const { host } = await mountSequenceBrowser(connection, "public");

    visibleRowByTitle(host, exactName.trim()).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    const dropButton = () => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((btn) => btn.textContent?.trim() === i18n.global.t("menuCustomization.objectActions.sequence.delete"));
    await vi.waitFor(() => expect(dropButton()).toBeDefined());
    dropButton()!.click();

    await vi.waitFor(() =>
      expect(rpc.buildDropObjectSql).toHaveBeenCalledWith(
        expect.objectContaining({
          databaseType: "postgres",
          objectType: "SEQUENCE",
          schema: exactSchema,
          name: exactName,
        }),
      ),
    );
  });
});
