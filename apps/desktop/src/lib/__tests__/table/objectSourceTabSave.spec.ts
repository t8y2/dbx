import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { serializeOpenTabs } from "@/lib/app/openTabsPersistence";
import { saveObjectSourceTab } from "@/lib/table/objectSourceTabSave";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";
import type { OracleRoutineOperation, OracleRoutineSaveInput } from "@/types/schemaDiff";

vi.mock("@/i18n", () => ({ default: { global: { t: (key: string) => key, locale: { value: "en-US" } } } }));
vi.mock("@/lib/backend/api", () => ({
  buildExecutableObjectSourceStatements: vi.fn(),
  buildNewObjectSourceStatements: vi.fn(),
  prepareOracleRoutineSave: vi.fn(),
  updateOracleRoutineOperationReferences: vi.fn(async () => {}),
  executeOracleRoutineOperation: vi.fn(),
  observeOracleRoutineOperation: vi.fn(),
  executeQuery: vi.fn(),
  executeBatch: vi.fn(),
  saveOpenTabsState: vi.fn(async () => {}),
}));

function operation(input: OracleRoutineSaveInput): OracleRoutineOperation {
  return {
    operationId: `approval-${input.identity.name}`,
    target: { connectionId: input.connectionId, database: input.database, schema: input.identity.owner, databaseType: "oceanbase-oracle", generation: 0 },
    identity: input.identity,
    lifecycle: "terminal",
    dispatched: true,
    acknowledged: true,
    readback: { identity: input.identity, state: "verified", exists: true, source: input.sql, version: null, definitionMatches: true, compilerMessages: [], issues: [] },
    error: null,
  };
}

function openDraft(name: string, kind: "FUNCTION" | "PACKAGE" | "PACKAGE_BODY" = "FUNCTION") {
  const connection = { id: `source-tab-${name}`, name: "Routine target", db_type: "oceanbase-oracle", is_production: true } as ConnectionConfig;
  useConnectionStore().connections.push(connection);
  const queryStore = useQueryStore();
  const original = kind === "FUNCTION" ? `CREATE OR REPLACE FUNCTION "APP"."${name}" RETURN NUMBER AS BEGIN RETURN 1; END;` : `CREATE OR REPLACE ${kind.replaceAll("_", " ")} "APP"."${name}" AS g NUMBER := 1; END "${name}";`;
  const sql = original.replace("RETURN 1", "RETURN 2").replace(":= 1", ":= 2");
  const id = queryStore.openObjectSourceTab({ connectionId: connection.id, database: "ORCL", schema: "APP", title: name, sql: original, objectSource: { name, schema: "APP", objectType: kind } });
  queryStore.updateSql(id, sql);
  const tab = queryStore.tabs.find((tab) => tab.id === id)!;
  const toast = vi.fn();
  const t = (key: string, values?: Record<string, unknown>) => `${key}${values ? `:${values.message}` : ""}`;
  return { connection, queryStore, tab, sql, original, toast, save: () => saveObjectSourceTab(tab, { connection, queryStore, t, toast }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  setActivePinia(createPinia());
  vi.mocked(api.buildExecutableObjectSourceStatements).mockImplementation(async ({ source }) => [source]);
  vi.mocked(api.prepareOracleRoutineSave).mockImplementation(async (input) => ({ ...operation(input), lifecycle: "prepared", dispatched: false, acknowledged: false, readback: null }));
  vi.mocked(api.executeOracleRoutineOperation).mockImplementation(async () => operation(vi.mocked(api.prepareOracleRoutineSave).mock.calls.at(-1)![0]));
});

describe("App object source tab Save handler", () => {
  it.each(["PACKAGE", "PACKAGE_BODY"] as const)("prepares %s before confirmation and saves only its approved draft", async (kind) => {
    const draft = openDraft(`Confirmed${kind}`, kind);
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toMatchObject({ sql: draft.sql }));
    expect(api.prepareOracleRoutineSave).toHaveBeenCalledExactlyOnceWith({ connectionId: draft.connection.id, database: "ORCL", identity: { owner: "APP", name: draft.tab.objectSource!.name, kind }, sql: draft.sql });
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
    safety.confirm();
    await expect(pending).resolves.toBe(true);
    expect(api.executeOracleRoutineOperation).toHaveBeenCalledExactlyOnceWith(`approval-Confirmed${kind}`, draft.sql);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(false);
  });

  it("waits for real production confirmation, then saves exactly the approved ID and SQL and marks the draft clean", async () => {
    const draft = openDraft("Confirmed");
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toMatchObject({ connectionName: draft.connection.name, database: "ORCL", sql: draft.sql, source: "production.sourceObjectSource" }));
    expect(api.prepareOracleRoutineSave).toHaveBeenCalledExactlyOnceWith({ connectionId: draft.connection.id, database: "ORCL", identity: { owner: "APP", name: "Confirmed", kind: "FUNCTION" }, sql: draft.sql });
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
    safety.confirm();
    await expect(pending).resolves.toBe(true);
    expect(api.executeOracleRoutineOperation).toHaveBeenCalledExactlyOnceWith("approval-Confirmed", draft.sql);
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(false);
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaved", 2000);
  });

  it("cancel preserves the actual dirty tab and dispatches nothing", async () => {
    const draft = openDraft("Canceled");
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
    safety.cancel();
    await expect(pending).resolves.toBe(false);
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(draft.tab.sql).toBe(draft.sql);
    expect(draft.tab.originalSql).toBe(draft.original);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
    expect(draft.toast).not.toHaveBeenCalled();
  });

  it("a target switch during confirmation prevents dispatch", async () => {
    const draft = openDraft("Retargeted");
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    draft.queryStore.updateDatabase(draft.tab.id, "OTHER");
    safety.confirm();
    await expect(pending).resolves.toBe(false);
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
  });

  it("does not dispatch a source version edited while confirmation is open", async () => {
    const draft = openDraft("EditedWhileConfirming");
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    const newer = draft.sql.replace("RETURN 2", "RETURN 3");
    draft.queryStore.updateSql(draft.tab.id, newer);
    safety.confirm();
    await expect(pending).resolves.toBe(false);
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
    expect(draft.tab.sql).toBe(newer);
    expect(draft.tab.originalSql).toBe(draft.original);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
  });

  it.each(["newer text", "original text"])("keeps %s open when the approved version finishes compiling", async (draftChange) => {
    const draft = openDraft("EditedDuringCompile");
    const newer = draftChange === "original text" ? draft.original : draft.sql.replace("RETURN 2", "RETURN 3");
    let finish!: () => void;
    vi.mocked(api.executeOracleRoutineOperation).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(operation(vi.mocked(api.prepareOracleRoutineSave).mock.calls.at(-1)![0]));
        }),
    );
    draft.queryStore.closeTabsByIds([draft.tab.id]);
    expect(draft.queryStore.closeConfirmDirtyTabIds).toEqual([draft.tab.id]);
    draft.queryStore.suspendCloseConfirm();
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    safety.confirm();
    await vi.waitFor(() => expect(api.executeOracleRoutineOperation).toHaveBeenCalledOnce());
    draft.queryStore.updateSql(draft.tab.id, newer);
    finish();
    await expect(pending).resolves.toBe(false);
    expect(draft.tab.sql).toBe(newer);
    expect(draft.tab.originalSql).toBe(draft.sql);
    expect(serializeOpenTabs([draft.tab])[0]).toMatchObject({ sql: newer, originalSql: draft.sql });
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
    expect(draft.queryStore.closeConfirmDirtyTabIds).toEqual([draft.tab.id]);
    expect(draft.queryStore.resumeCloseConfirm()).toBe(true);
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaved", 2000);
  });

  it.each(["FUNCTION", "PACKAGE", "PACKAGE_BODY"] as const)("INVALID %s readback retains the actual dirty tab and compiler location", async (kind) => {
    const draft = openDraft(`InvalidReadback${kind}`, kind);
    vi.mocked(api.executeOracleRoutineOperation).mockImplementationOnce(async () => {
      const result = operation(vi.mocked(api.prepareOracleRoutineSave).mock.calls.at(-1)![0]);
      result.readback!.state = "invalid";
      result.readback!.compilerMessages = [{ attribute: "ERROR", line: 3, position: 12, text: "missing identifier" }];
      return result;
    });
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    safety.confirm();
    await expect(pending).resolves.toBe(false);
    expect(draft.tab.sql).toBe(draft.sql);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
    expect(draft.tab.objectSourceCompileErrors?.messages).toMatchObject([{ line: 3, position: 12, text: "missing identifier", unlocated: true }]);
    expect(draft.tab.uiState?.activeOutputView).toBe("messages");
    expect(draft.toast).not.toHaveBeenCalled();
    expect(draft.toast).not.toHaveBeenCalledWith("objects.sourceSaved", 2000);
  });

  it.each(["matching", "changed", "unconfirmed", "readback-failed"])("checks the exact write before revealing a %s diagnostic", async (scenario) => {
    const draft = openDraft("CompilerPosition");
    vi.mocked(api.executeOracleRoutineOperation).mockImplementationOnce(async () => {
      const result = operation(vi.mocked(api.prepareOracleRoutineSave).mock.calls.at(-1)![0]);
      result.acknowledged = scenario !== "unconfirmed";
      result.readback!.definitionMatches = scenario !== "changed";
      result.readback!.state = scenario === "readback-failed" ? "readback-failed" : "invalid";
      result.readback!.compilerMessages = [{ attribute: "ERROR", line: 1, position: 1, text: "PLS-00201" }];
      return result;
    });
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    safety.confirm();
    await expect(pending).resolves.toBe(false);
    if (scenario === "matching") {
      expect(draft.tab.editorRevealRequest).toMatchObject({ line: 1, column: draft.sql.indexOf("FUNCTION") + 1 });
      expect(draft.tab.uiState?.activeOutputView).toBe("messages");
      expect(draft.toast).not.toHaveBeenCalled();
    } else {
      expect(draft.tab.objectSourceCompileErrors).toBeUndefined();
      expect(draft.tab.editorRevealRequest).toBeUndefined();
      expect(draft.toast).toHaveBeenCalledWith(expect.stringContaining("PLS-00201"), 5000);
    }
  });

  it("does not attach compiler locations to source edited after the save started", async () => {
    const draft = openDraft("EditedBeforeInvalidReadback");
    const newer = draft.sql.replace("RETURN 2", "RETURN 3");
    vi.mocked(api.executeOracleRoutineOperation).mockImplementationOnce(async () => {
      draft.queryStore.updateSql(draft.tab.id, newer);
      const result = operation(vi.mocked(api.prepareOracleRoutineSave).mock.calls.at(-1)![0]);
      result.readback!.state = "invalid";
      result.readback!.compilerMessages = [{ attribute: "ERROR", line: 3, position: 12, text: "missing identifier" }];
      return result;
    });
    const pending = draft.save();
    const safety = useProductionSafetyStore();
    await vi.waitFor(() => expect(safety.pending).toBeDefined());
    safety.confirm();
    await expect(pending).resolves.toBe(false);
    expect(draft.tab.sql).toBe(newer);
    expect(draft.tab.objectSourceCompileErrors).toBeUndefined();
    expect(draft.toast).toHaveBeenCalledWith(expect.stringContaining("ERROR 3:12 missing identifier"), 5000);
  });

  it("preserves backend object-message errors", async () => {
    const draft = openDraft("BackendMessage");
    vi.mocked(api.buildExecutableObjectSourceStatements).mockRejectedValueOnce({ message: "Source validation failed" });
    await expect(draft.save()).resolves.toBe(false);
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaveFailed:Source validation failed", 5000);
    expect(api.executeOracleRoutineOperation).not.toHaveBeenCalled();
  });
});

describe("trigger source tab Save handler", () => {
  function openTriggerDraft(dbType: "mysql" | "oracle") {
    const connection = { id: `trigger-tab-${dbType}`, name: "Trigger target", db_type: dbType, is_production: false } as ConnectionConfig;
    useConnectionStore().connections.push(connection);
    const queryStore = useQueryStore();
    const original = "CREATE TRIGGER `trg_orders` BEFORE INSERT ON `orders` FOR EACH ROW SET NEW.updated_at = NOW()";
    const sql = original.replace("NOW()", "CURRENT_TIMESTAMP");
    const id = queryStore.openObjectSourceTab({ connectionId: connection.id, database: "shop", schema: "shop", title: "trg_orders", sql: original, objectSource: { name: "trg_orders", schema: "shop", objectType: "TRIGGER" } });
    queryStore.updateSql(id, sql);
    const tab = queryStore.tabs.find((tab) => tab.id === id)!;
    const toast = vi.fn();
    const t = (key: string, values?: Record<string, unknown>) => `${key}${values ? `:${values.message}` : ""}`;
    return { connection, queryStore, tab, sql, original, toast, t, save: () => saveObjectSourceTab(tab, { connection, queryStore, t, toast }) };
  }

  it("saves a MySQL trigger through the executable DROP+CREATE statements", async () => {
    const draft = openTriggerDraft("mysql");
    // Statement generation lives in dbx-sql-core (see its trigger tests); here the
    // mocked builder stands in for the Rust DROP+CREATE output.
    vi.mocked(api.buildExecutableObjectSourceStatements).mockResolvedValueOnce(["DROP TRIGGER IF EXISTS `shop`.`trg_orders`;", `${draft.sql};`]);
    await expect(draft.save()).resolves.toBe(true);

    expect(api.buildExecutableObjectSourceStatements).toHaveBeenCalledExactlyOnceWith({
      databaseType: "mysql",
      objectType: "TRIGGER",
      schema: "shop",
      name: "trg_orders",
      source: draft.sql,
    });
    expect(api.executeQuery.mock.calls.map((call) => call[2])).toEqual(["DROP TRIGGER IF EXISTS `shop`.`trg_orders`;", `${draft.sql};`]);
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaved", 2000);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(false);
  });

  it("routes an Oracle trigger save to the trigger source action instead of generic statements", async () => {
    const draft = openTriggerDraft("oracle");
    const runAction = vi.spyOn(draft.queryStore, "runOracleTriggerSourceAction").mockResolvedValue(true);
    await expect(draft.save()).resolves.toBe(true);

    expect(runAction).toHaveBeenCalledExactlyOnceWith(draft.tab.id);
    expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
  });
});

describe("template draft Save handler", () => {
  const template = "DELIMITER $$\n\nCREATE PROCEDURE `shop`.`new_procedure`()\nBEGIN\n  SELECT 1;\nEND$$\n\nDELIMITER ;";
  const created = "CREATE PROCEDURE `shop`.`new_customer_report`()\nBEGIN\n  SELECT 1;\nEND;";

  // The sidebar's own sequence for "New procedure" (issue #16030): a plain query tab, the
  // template, then the draft identity. `sql` is what the user made of the template.
  function openTemplateDraft(sql: string, overrides: Partial<ConnectionConfig> = {}) {
    const connection = { id: "template-draft-mysql", name: "Draft target", db_type: "mysql", is_production: false, ...overrides } as ConnectionConfig;
    const connectionStore = useConnectionStore();
    connectionStore.connections.push(connection);
    const queryStore = useQueryStore();
    const id = queryStore.createTab(connection.id, "shop", "contextMenu.createProcedure", "query");
    queryStore.updateSql(id, template);
    queryStore.setObjectSource(id, { name: "new_procedure", objectType: "PROCEDURE", draft: true });
    queryStore.updateSql(id, sql);
    const tab = queryStore.tabs.find((tab) => tab.id === id)!;
    const toast = vi.fn();
    const t = (key: string, values?: Record<string, unknown>) => `${key}${values ? `:${values.message}` : ""}`;
    return { queryStore, tab, sql, toast, save: () => saveObjectSourceTab(tab, { connection, queryStore, t, toast }) };
  }

  const createsReport = () => vi.mocked(api.buildNewObjectSourceStatements).mockResolvedValueOnce({ statements: [created], target: { name: "new_customer_report" } });

  // Reviewer scenario: `new_procedure` already exists in the database and the draft is renamed.
  // The first save must create and nothing else.
  it("creates the draft with create-only statements, then binds the tab to the new routine", async () => {
    const renamed = template.replace("new_procedure", "new_customer_report");
    const draft = openTemplateDraft(renamed);
    createsReport();

    await expect(draft.save()).resolves.toBe(true);

    expect(api.buildNewObjectSourceStatements).toHaveBeenCalledExactlyOnceWith({ databaseType: "mysql", objectType: "PROCEDURE", schema: "shop", name: "new_procedure", source: renamed });
    expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
    expect(api.executeQuery.mock.calls.map((call) => call[2])).toEqual([created]);
    expect(draft.tab.objectSource).toEqual({ schema: "shop", name: "new_customer_report", objectType: "PROCEDURE" });
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(false);
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaved", 2000);
  });

  // The save after that is an ordinary object save: it replaces the routine the tab is bound
  // to, and never goes near the placeholder name.
  it("saves again from the bound tab by replacing only the new routine", async () => {
    const draft = openTemplateDraft(template.replace("new_procedure", "new_customer_report"));
    createsReport();
    await draft.save();
    const edited = draft.sql.replace("SELECT 1", "SELECT 2");
    draft.queryStore.updateSql(draft.tab.id, edited);
    const replacement = ["DROP PROCEDURE IF EXISTS `shop`.`new_customer_report`;", "CREATE PROCEDURE `shop`.`new_customer_report`()\nBEGIN\n  SELECT 2;\nEND;"];
    vi.mocked(api.buildExecutableObjectSourceStatements).mockResolvedValueOnce(replacement);

    await expect(draft.save()).resolves.toBe(true);

    expect(api.buildNewObjectSourceStatements).toHaveBeenCalledTimes(1);
    expect(api.buildExecutableObjectSourceStatements).toHaveBeenLastCalledWith({ databaseType: "mysql", objectType: "PROCEDURE", schema: "shop", name: "new_customer_report", source: edited });
    expect(api.executeQuery.mock.calls.map((call) => call[2])).toEqual([created]);
    expect(api.executeBatch).toHaveBeenCalledExactlyOnceWith("template-draft-mysql", "shop", replacement, "shop", undefined, false);
    expect(replacement.some((sql) => sql.includes("new_procedure"))).toBe(false);
  });

  it("keeps procedure bodies intact and preserves the dirty tab without replaying a failed batch", async () => {
    const draft = openTemplateDraft(template.replace("new_procedure", "new_customer_report"));
    createsReport();
    await draft.save();
    const edited = created.replace("  SELECT 1;", "  SELECT 'a;b';\n".repeat(1000));
    draft.queryStore.updateSql(draft.tab.id, edited);
    const cleanup = "DROP PROCEDURE IF EXISTS shop.dbx_routine_check_1;";
    const plan = [cleanup, edited.replace("new_customer_report", "dbx_routine_check_1"), cleanup, "DROP PROCEDURE IF EXISTS shop.new_customer_report;", edited];
    vi.mocked(api.buildExecutableObjectSourceStatements).mockResolvedValueOnce(plan);
    vi.mocked(api.executeBatch).mockRejectedValueOnce(new Error("Statement 2 failed: 1064"));

    await expect(draft.save()).resolves.toBe(false);

    expect(api.executeBatch).toHaveBeenCalledExactlyOnceWith("template-draft-mysql", "shop", plan, "shop", undefined, false);
    expect(api.executeQuery.mock.calls.map((call) => call[2])).toEqual([created]);
    expect(draft.toast).toHaveBeenLastCalledWith("objects.sourceSaveFailed:Statement 2 failed: 1064", 5000);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
    expect(draft.tab.sql).toBe(edited);
  });

  it.each([
    ["JDBC", { db_type: "jdbc", jdbc_driver_class: "com.mysql.cj.jdbc.Driver" }],
    ["HTTP tunnel", { transport_layers: [{ type: "http_tunnel", id: "tunnel", url: "https://example.invalid/" }] }],
    ["compatible driver", { driver_profile: "mariadb" }],
  ] satisfies [string, Partial<ConnectionConfig>][])("keeps per-statement saves for %s", async (_label, connection) => {
    const draft = openTemplateDraft(template.replace("new_procedure", "new_customer_report"), connection);
    createsReport();
    await draft.save();
    const edited = created.replace("SELECT 1", "SELECT 2");
    draft.queryStore.updateSql(draft.tab.id, edited);
    const replacement = ["DROP PROCEDURE IF EXISTS shop.new_customer_report;", edited];
    vi.mocked(api.buildExecutableObjectSourceStatements).mockResolvedValueOnce(replacement);

    await expect(draft.save()).resolves.toBe(true);

    expect(api.executeBatch).not.toHaveBeenCalled();
    expect(api.executeQuery.mock.calls.map((call) => call[2])).toEqual([created, ...replacement]);
  });

  // The tab only binds itself to an object it can place in its own schema. Anything else keeps
  // it a draft, so the next save still creates and cannot drop a guessed name.
  it.each([
    ["a routine in another schema", { name: "report", schema: "archive" }],
    ["a declaration that could not be read", undefined],
  ] as const)("keeps the tab a draft after creating %s", async (_label, target) => {
    const renamed = template.replace("new_procedure", "new_customer_report");
    const draft = openTemplateDraft(renamed);
    vi.mocked(api.buildNewObjectSourceStatements).mockResolvedValueOnce({ statements: [created], ...(target ? { target } : {}) });

    await expect(draft.save()).resolves.toBe(true);
    expect(draft.tab.objectSource).toEqual({ name: "new_procedure", objectType: "PROCEDURE", draft: true });

    createsReport();
    await draft.save();
    expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
    expect(api.buildNewObjectSourceStatements).toHaveBeenCalledTimes(2);
  });

  // A name that is already taken fails on the server; the draft is still a draft afterwards.
  it("keeps the tab a draft when the CREATE fails", async () => {
    const draft = openTemplateDraft(template.replace("new_procedure", "new_customer_report"));
    createsReport();
    vi.mocked(api.executeQuery).mockRejectedValueOnce({ message: "PROCEDURE shop.new_customer_report already exists" });

    await expect(draft.save()).resolves.toBe(false);

    expect(draft.tab.objectSource).toEqual({ name: "new_procedure", objectType: "PROCEDURE", draft: true });
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(true);
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaveFailed:PROCEDURE shop.new_customer_report already exists", 5000);
  });
});
