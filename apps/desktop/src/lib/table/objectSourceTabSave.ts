import type { ConnectionConfig, DatabaseType, QueryTab } from "@/types/database";
import { useConnectionStore } from "@/stores/connectionStore";
import type { useQueryStore } from "@/stores/queryStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { assertSourceIdentity, beginSourceSave } from "@/lib/table/objectSourceIdentity";
import { buildExecutableObjectSourceStatements, buildNewObjectSourceStatements, type NewObjectSourceStatements, objectSourceSaveSuccessMessage, prepareObjectSourceSave } from "@/lib/table/objectSourceEditor";
import { requestOracleTypeManagement } from "@/lib/table/oracleTypeManagementRequest";
import { OracleRoutineWriteError, oracleRoutineWriteWasCommitted } from "@/lib/table/oracleRoutineWrite";
import { supportsOracleCompileErrors } from "@/lib/table/oracleObjectCompileErrors";

interface ObjectSourceTabSaveContext {
  connection?: ConnectionConfig;
  queryStore: Pick<ReturnType<typeof useQueryStore>, "tabs" | "getObjectSourceIdentitySnapshot" | "markTabClean" | "runOracleTriggerSourceAction" | "setObjectSource" | "setObjectSourceSaveStage" | "setObjectSourceCompileErrors">;
  t: (key: string, values?: Record<string, unknown>) => string;
  toast: (message: string, duration?: number) => void;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (GaussDB M/B/MYSQL mode reports a backtick). */
  identifierQuote?: string;
}

/**
 * Mirrors a save's compile result onto the object's sidebar node. The tab already
 * knows whether the object is VALID, so the tree only needs its badge updated --
 * not the schema re-listed, which would drop the user's scroll position.
 *
 * Oracle-only: other engines' saves never carry a compile verdict, and their tree
 * nodes have no validity to show.
 */
function markSavedObjectValidity(tab: QueryTab, databaseType: DatabaseType | undefined, valid: boolean) {
  if (!supportsOracleCompileErrors(databaseType)) return;
  const source = tab.objectSource;
  if (!source) return;
  useConnectionStore().setObjectNodeValidity({
    connectionId: tab.connectionId,
    database: tab.database,
    schema: source.schema || tab.schema || tab.database,
    // 左树的节点类型是 package-body 这种写法，页签里是 PACKAGE_BODY。
    objectType: source.objectType.toLowerCase().replaceAll("_", "-"),
    name: source.name,
    valid,
  });
}

/**
 * A saved draft becomes an ordinary object tab bound to what it just created: the next save
 * replaces that object, and only that one, and a reload reads it back.
 *
 * The tab stays a draft when the object cannot be placed in the tab's own schema (the source
 * qualified another one) or when its header could not be read. Binding it to a guessed name
 * would aim the next save's DROP at an object the user never created.
 */
function bindSavedDraft(queryStore: ObjectSourceTabSaveContext["queryStore"], tab: QueryTab, source: NonNullable<QueryTab["objectSource"]>, target: NewObjectSourceStatements["target"], schema: string) {
  if (!target || (target.schema ?? schema) !== schema) return;
  queryStore.setObjectSource(tab.id, { schema, name: target.name, objectType: source.objectType });
}

/** App's source-tab Save/Save-and-close handler, including confirmation and clean timing. */
export async function saveObjectSourceTab(tab: QueryTab, { connection, queryStore, t, toast, identifierQuote }: ObjectSourceTabSaveContext): Promise<boolean> {
  const source = tab.objectSource;
  if (!connection || !source) return false;
  const { connectionId, database, sql } = tab;
  const schema = source.schema || tab.schema || database;
  const targetIsCurrent = () => queryStore.tabs.includes(tab) && tab.objectSource === source && tab.connectionId === connectionId && tab.database === database && (source.schema || tab.schema || database) === schema;
  let save: Awaited<ReturnType<typeof prepareObjectSourceSave>> | undefined;
  // Declared outside the try so the catch can tell an Oracle result from a plain failure.
  const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection.db_type;

  try {
    if (isOracleFamilyTypeSource(databaseType, source.objectType)) {
      if (!tab.typeSourceEditing && (!tab.typeManagementDraft || tab.typeManagementDraft.state === "complete")) return false;
      if (!tab.typeManagementDraft || tab.typeManagementDraft.state === "complete") assertSourceIdentity(queryStore.getObjectSourceIdentitySnapshot(tab)!);
      const owner = schema;
      const result = await requestOracleTypeManagement({
        target: { connectionId, database, owner, name: source.name, databaseType: databaseType as "oracle" | "oceanbase-oracle" | "dameng" },
        operation: source.objectType === "TYPE_BODY" ? "save-body" : "save-spec",
        source: sql,
        baseSource: tab.originalSql,
        tabId: tab.id,
        isCurrent: () => queryStore.tabs.includes(tab) && tab.objectSource === source && tab.connectionId === connectionId && tab.database === database && (source.schema || tab.schema || database) === owner && tab.sql === sql,
      });
      if (result.complete) toast(t("objects.sourceSaved"), 2000);
      return result.complete;
    }
    const identity = queryStore.getObjectSourceIdentitySnapshot(tab)!;
    assertSourceIdentity(identity);
    if (source.objectType === "TRIGGER" && ["oracle", "oceanbase-oracle", "dameng"].includes(databaseType)) return await queryStore.runOracleTriggerSourceAction(tab.id);
    // Each of these is a backend round trip; together they can run for seconds, so the
    // tab advertises the current phase instead of leaving the editor looking idle.
    queryStore.setObjectSourceSaveStage(tab.id, "validating");
    // A new attempt supersedes whatever the previous one reported.
    queryStore.setObjectSourceCompileErrors(tab.id, undefined);
    const statementInput = { databaseType, objectType: source.objectType, schema, name: source.name, source: sql, identifierQuote };
    // A draft has no object in the database yet: it only creates. The backend reports which
    // object that will be, so the tab can bind itself to it once the DDL is committed.
    const draft = source.draft ? await buildNewObjectSourceStatements(statementInput) : undefined;
    const statements = draft ? draft.statements : await buildExecutableObjectSourceStatements(statementInput);
    queryStore.setObjectSourceSaveStage(tab.id, "preparing");
    save = await prepareObjectSourceSave(connectionId, database, databaseType, statements, schema, { objectType: source.objectType, name: source.name });
    const preparedSave = save;
    const execute = async () => {
      if (!targetIsCurrent()) return;
      const release = beginSourceSave(identity);
      // The production guard may hold the draft at a confirmation dialog, so the
      // executing phase starts here rather than before it.
      queryStore.setObjectSourceSaveStage(tab.id, "executing");
      try {
        const operation = await preparedSave();
        // The DDL is committed by now; what remains is reading the object back.
        queryStore.setObjectSourceSaveStage(tab.id, "verifying");
        return { operation };
      } finally {
        release();
      }
    };
    const executableSql = statements.filter((sql) => sql.trim()).join(";\n");
    let result;
    if (executableSql.trim()) result = await executeWithProductionSqlGuard({ connection, database, sql: executableSql, source: t("production.sourceObjectSource"), execute });
    else result = await execute();
    if (!result || !targetIsCurrent()) return false;
    // Bind before the badge: a draft's validity belongs to the object it just created,
    // not to the placeholder name the tab carried before the save. The binding follows the
    // object the database now holds, so it does not depend on the editor's text being the
    // text that was sent.
    if (draft) bindSavedDraft(queryStore, tab, source, draft.target, schema);
    if (tab.sql === sql) {
      queryStore.markTabClean(tab);
      markSavedObjectValidity(tab, databaseType, true);
    }
    toast(objectSourceSaveSuccessMessage(t("objects.sourceSaved"), result.operation), result.operation?.readback?.compilerMessages.length ? 6000 : 2000);
    return true;
  } catch (error: unknown) {
    // Oracle accepts the DDL and then reports compilation errors with line/column
    // numbers. They used to survive only as one line of toast text; keeping them on
    // the tab lets the editor list them, jump to the offending line and hand them to AI.
    if (error instanceof OracleRoutineWriteError && error.operation && targetIsCurrent() && tab.sql === sql) {
      const readback = error.operation.readback;
      const messages = [...(readback?.compilerMessages ?? []), ...(readback?.packageCompanion?.compilerMessages ?? [])];
      // A reconciliation that noticed the draft changed reports on text the editor no
      // longer holds; its line numbers would point at the wrong lines here.
      if (!(error.reconciled && error.reconciledDraftChanged)) {
        queryStore.setObjectSourceCompileErrors(tab.id, { name: source.name, objectType: source.objectType, messages });
      }
      // The badge mirrors the object the database holds, not the draft on screen, so a
      // committed write with an invalid read-back leaves it INVALID even when this click
      // was only a status check of that write. A missing or mismatched read-back says
      // nothing about validity.
      if (error.operation.dispatched && error.operation.acknowledged && readback?.state === "invalid") {
        markSavedObjectValidity(tab, databaseType, false);
      }
      // Oracle commits the DDL and only then reports the compilation errors, so the
      // database holds exactly this draft: the tab is no longer unsaved. Only this
      // save's own dispatch may clean it -- a reconciliation never sent this draft.
      if (oracleRoutineWriteWasCommitted(error)) {
        queryStore.markTabClean(tab);
      }
    }
    const message = error && typeof error === "object" && "message" in error ? error.message : undefined;
    // The DDL is already committed when Oracle reported the readback failure, so
    // "failed to save" would be a lie about what the database now holds.
    toast(t(oracleRoutineWriteWasCommitted(error) ? "objects.sourceSaveCommitted" : "objects.sourceSaveFailed", { message: message || String(error) }), 5000);
    return false;
  } finally {
    queryStore.setObjectSourceSaveStage(tab.id, undefined);
    await save?.dispose?.();
  }
}
