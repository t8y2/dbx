// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig, DatabaseType, TableStructureEditorDraft, TriggerInfo } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

const rpc = vi.hoisted(() => ({
  listPlugins: vi.fn(async () => []),
  listInstalledAgents: vi.fn(async () => []),
  checkConnectionHealth: vi.fn(async () => undefined),
  disconnectDb: vi.fn(async () => undefined),
  loadSchemaCache: vi.fn(async () => null),
  saveSchemaCache: vi.fn(async () => undefined),
  deleteSchemaCachePrefix: vi.fn(async () => undefined),
  listDataTypes: vi.fn(async () => ["NUMBER"]),
  getColumns: vi.fn(async () => [{ name: "ID", data_type: "NUMBER", is_nullable: true, is_primary_key: false, column_default: null }]),
  listTriggers: vi.fn(),
  getTableComment: vi.fn(async () => ""),
  getTablePartitionStatus: vi.fn(async () => ({ isPartitionedParent: false, isPartition: false, isForeign: false })),
  buildTableStructureChangeSql: vi.fn(async () => ({ statements: [], warnings: [] })),
  getTableDisplayDdl: vi.fn<(connectionId: string, database: string, schema: string, tableName: string, objectType: string) => Promise<string>>(),
}));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...rpc }));

const editioningDdl = 'CREATE OR REPLACE FORCE EDITIONABLE EDITIONING VIEW "APP"."V" AS SELECT "ID" FROM "BASE"';
const ordinaryDdl = 'CREATE OR REPLACE FORCE EDITIONABLE VIEW "APP"."V" AS SELECT "ID" FROM "BASE"';

let app: App | undefined;
let mountCount = 0;

beforeEach(() => {
  vi.clearAllMocks();
  rpc.listTriggers.mockReset().mockResolvedValue([]);
  rpc.getTableDisplayDdl.mockReset();
  i18n.global.locale.value = "en";
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
});

async function mountView(databaseType: DatabaseType) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connectionId = `trigger-timing-${++mountCount}`;
  const connections = useConnectionStore();
  connections.connections = [{ id: connectionId, name: "Trigger timing", db_type: databaseType, username: "APP", database: "service" } as ConnectionConfig];
  connections.connectedIds.add(connectionId);

  const host = document.body.appendChild(document.createElement("div"));
  let draft: TableStructureEditorDraft | undefined;
  app = createApp({
    render: () =>
      h(
        TooltipProvider,
        {},
        {
          default: () =>
            h(TableStructureEditor, {
              connectionId,
              database: "service",
              schema: "APP",
              tableName: "V",
              tableType: "view",
              initialTab: "triggers",
              "onUpdate:draft": (value?: TableStructureEditorDraft) => (draft = value),
            }),
        },
      ),
  });
  app.use(pinia);
  app.use(i18n);
  app.component("LightTooltip", LightTooltip);
  app.mount(host);

  const addButton = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("structureEditor.addTrigger")}"]`);
  const newTriggerTiming = () => draft?.triggers.find((trigger) => !trigger.original)?.timing;
  await vi.waitFor(
    () => {
      expect(rpc.listTriggers).toHaveBeenCalled();
      expect(draft?.triggersLoaded, host.querySelector('[role="alert"]')?.textContent ?? host.textContent ?? "").toBe(true);
      expect(addButton()?.disabled).toBe(false);
    },
    { timeout: 5000 },
  );
  return { host, addButton, newTriggerTiming, connections, connectionId };
}

it.each([
  [ordinaryDdl, "INSTEAD OF", ["INSTEAD OF"]],
  [editioningDdl, "BEFORE EACH ROW", ["BEFORE", "AFTER"]],
] as const)("waits for the first Oracle view trigger's DDL and chooses its timing (%s)", async (ddl, timing, options) => {
  const ddlRead = Promise.withResolvers<string>();
  rpc.getTableDisplayDdl.mockReturnValue(ddlRead.promise);
  const { host, addButton, newTriggerTiming } = await mountView("oracle");

  addButton()!.click();
  await vi.waitFor(() => {
    expect(rpc.getTableDisplayDdl.mock.calls[0]?.slice(3, 5)).toEqual(["V", "VIEW"]);
    expect(addButton()?.disabled).toBe(true);
    expect(newTriggerTiming()).toBeUndefined();
  });
  ddlRead.resolve(ddl);

  await vi.waitFor(
    () => {
      expect(newTriggerTiming()).toBe(timing);
      const radios = [...host.querySelectorAll<HTMLInputElement>('[data-trigger-parameters] fieldset:first-child input[type="radio"]')];
      expect(radios.map((radio) => radio.parentElement?.textContent?.trim())).toEqual(options);
      expect(radios[0]?.checked).toBe(true);
    },
    { timeout: 6000 },
  );
});

it.each(["permission denied", "No DDL available"])("blocks the first Oracle view trigger on %s and retries the DDL read", async (message) => {
  if (message === "permission denied") rpc.getTableDisplayDdl.mockRejectedValueOnce(new Error(message));
  else rpc.getTableDisplayDdl.mockResolvedValueOnce(" ");
  rpc.getTableDisplayDdl.mockResolvedValueOnce(editioningDdl);
  const { host, addButton, newTriggerTiming } = await mountView("oracle");

  addButton()!.click();
  await vi.waitFor(() => {
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(addButton()?.disabled).toBe(false);
    expect(newTriggerTiming()).toBeUndefined();
  });

  addButton()!.click();
  await vi.waitFor(() => expect(newTriggerTiming()).toBe("BEFORE EACH ROW"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(rpc.getTableDisplayDdl).toHaveBeenCalledTimes(2);
});

it("keeps an existing compound trigger selectable when the Oracle view DDL read fails", async () => {
  rpc.listTriggers.mockResolvedValue([{ name: "EXISTING", timing: "COMPOUND", event: "INSERT", statement: "BEGIN NULL; END;" }] satisfies TriggerInfo[]);
  rpc.getTableDisplayDdl.mockRejectedValueOnce(new Error("permission denied"));
  const { host, addButton, newTriggerTiming } = await mountView("oracle");

  addButton()!.click();
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("permission denied"));
  expect(newTriggerTiming()).toBeUndefined();
  const existing = host.querySelector<HTMLElement>('span[title="EXISTING"]');
  expect(existing).not.toBeNull();
  existing!.click();
  await vi.waitFor(() => expect(host.querySelector("[data-trigger-parameters]")).not.toBeNull());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("permission denied");
});

it("releases the Oracle view DDL loading state when a retained editor reconnects", async () => {
  const ddlRead = Promise.withResolvers<string>();
  rpc.getTableDisplayDdl.mockReturnValueOnce(ddlRead.promise).mockResolvedValueOnce(editioningDdl);
  const { host, addButton, newTriggerTiming, connections, connectionId } = await mountView("oracle");
  const refreshButton = () => host.querySelector<HTMLButtonElement>("[data-refresh-structure-shortcut]");

  addButton()!.click();
  await vi.waitFor(() => {
    expect(rpc.getTableDisplayDdl).toHaveBeenCalledTimes(1);
    expect(addButton()?.disabled).toBe(true);
    expect(refreshButton()?.disabled).toBe(true);
  });
  await connections.disconnect(connectionId, { skipTabHandling: true });
  connections.connectedIds.add(connectionId);
  ddlRead.resolve(ordinaryDdl);

  await vi.waitFor(() => {
    expect(addButton()?.disabled).toBe(false);
    expect(refreshButton()?.disabled).toBe(false);
    expect(newTriggerTiming()).toBeUndefined();
  });
  addButton()!.click();
  await vi.waitFor(() => expect(newTriggerTiming()).toBe("BEFORE EACH ROW"));
});

it("discards a pending Oracle trigger addition after the editor switches tabs", async () => {
  const ddlRead = Promise.withResolvers<string>();
  rpc.getTableDisplayDdl.mockReturnValue(ddlRead.promise);
  const { host, addButton, newTriggerTiming } = await mountView("oracle");
  addButton()!.click();
  await vi.waitFor(() => expect(rpc.getTableDisplayDdl).toHaveBeenCalledTimes(1), { timeout: 5000 });

  const ddlTab = [...host.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent?.trim() === "DDL");
  ddlTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  await vi.waitFor(() => expect(ddlTab?.getAttribute("aria-selected")).toBe("true"));
  ddlRead.resolve(editioningDdl);

  await vi.waitFor(() => expect(host.querySelector(".structure-ddl-editor .cm-content")?.textContent).toContain("EDITIONING"), { timeout: 6000 });
  expect(newTriggerTiming()).toBeUndefined();
  expect(ddlTab?.getAttribute("aria-selected")).toBe("true");
});

it.each([
  ["AFTER STATEMENT", "BEFORE EACH ROW"],
  ["INSTEAD OF", "INSTEAD OF"],
])("uses an existing Oracle trigger's %s timing without fetching view DDL", async (existingTiming, expected) => {
  rpc.listTriggers.mockResolvedValue([{ name: "EXISTING", timing: existingTiming, event: "INSERT", statement: "BEGIN NULL; END;" }] satisfies TriggerInfo[]);
  const { addButton, newTriggerTiming } = await mountView("oracle");
  addButton()!.click();

  await vi.waitFor(() => expect(newTriggerTiming()).toBe(expected));
  expect(rpc.getTableDisplayDdl).not.toHaveBeenCalled();
});

it.each(["sqlserver", "iris", "yashandb"] as const)("starts a %s view trigger with INSTEAD OF without loading Oracle view DDL", async (databaseType) => {
  const { addButton, newTriggerTiming } = await mountView(databaseType);
  addButton()!.click();

  await vi.waitFor(() => expect(newTriggerTiming()).toBe("INSTEAD OF"));
  expect(rpc.getTableDisplayDdl).not.toHaveBeenCalled();
});
