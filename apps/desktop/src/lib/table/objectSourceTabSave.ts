import type { ConnectionConfig, QueryTab } from "@/types/database";
import type { useQueryStore } from "@/stores/queryStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { assertSourceIdentity, beginSourceSave } from "@/lib/table/objectSourceIdentity";
import { buildExecutableObjectSourceStatements, buildNewObjectSourceStatements, type NewObjectSourceStatements, objectSourceSaveSuccessMessage, prepareObjectSourceSave } from "@/lib/table/objectSourceEditor";
import { buildPostgresViewRebuildRequest, planPostgresViewRebuild } from "@/lib/table/postgresViewRebuild";
import { requestOracleTypeManagement } from "@/lib/table/oracleTypeManagementRequest";
import { OracleRoutineWriteError } from "@/lib/table/oracleRoutineWrite";
import { executeInTransaction } from "@/lib/backend/api";
import i18n from "@/i18n";

/** Shown when the edited view changes an existing column and the user declines the rebuild. */
export function postgresViewRebuildDeclinedMessage(): string {
  return String(i18n.global.t("objects.postgresViewRebuildDeclined"));
}

/** Shown when a materialized view depends on the view, which a rebuild cannot recreate safely. */
export function postgresViewRebuildBlockedMessage(blockers: string[]): string {
  return String(i18n.global.t("objects.postgresViewRebuildBlocked", { objects: blockers.join(", ") }));
}

interface ConfirmPostgresViewRebuildInput {
  title: string;
  message: string;
  confirmLabel: string;
}

interface ObjectSourceTabSaveContext {
  connection?: ConnectionConfig;
  queryStore: Pick<ReturnType<typeof useQueryStore>, "tabs" | "getObjectSourceIdentitySnapshot" | "markTabClean" | "runOracleTriggerSourceAction" | "setObjectSource" | "setObjectSourceSaveStage" | "setObjectSourceCompileErrors">;
  t: (key: string, values?: Record<string, unknown>) => string;
  toast: (message: string, duration?: number) => void;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (GaussDB M/B/M/MySQL mode reports a backtick). */
  identifierQuote?: string;
  /**
   * Asks the user to confirm dropping and recreating a PostgreSQL view whose columns changed
   * shape. Without it the save refuses the change instead of sending a statement PostgreSQL
   * is known to reject (#15981).
   */
  confirmPostgresViewRebuild?: (input: ConfirmPostgresViewRebuildInput) => Promise<boolean>;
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
export async function saveObjectSourceTab(tab: QueryTab, { connection, queryStore, t, toast, identifierQuote, confirmPostgresViewRebuild }: ObjectSourceTabSaveContext): Promise<boolean> {
  const source = tab.objectSource;
  if (!connection || !source) return false;
  const { connectionId, database, sql } = tab;
  const schema = source.schema || tab.schema || database;
  const targetIsCurrent = () => queryStore.tabs.includes(tab) && tab.objectSource === source && tab.connectionId === connectionId && tab.database === database && (source.schema || tab.schema || database) === schema;
  let save: Awaited<ReturnType<typeof prepareObjectSourceSave>> | undefined;

  try {
    const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection.db_type;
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

    // PostgreSQL only accepts CREATE OR REPLACE VIEW while the existing columns keep their
    // name, order and type; anything else needs the view rebuilt, which drops its owner,
    // grants and dependents. Ask before destroying them (#15981).
    const viewPlan = source.draft ? null : await planPostgresViewRebuild({ connectionId, database, databaseType, objectType: source.objectType, schema, name: source.name, source: sql });
    if (viewPlan?.needsRebuild) {
      // A materialized view blocks `DROP VIEW`, and recreating one means re-running its query
      // inside the rebuild transaction — a lock hold DBX cannot size up front. Refuse before
      // asking for confirmation rather than failing halfway through the rebuild.
      if (viewPlan.blockers.length) {
        toast(postgresViewRebuildBlockedMessage(viewPlan.blockers), 8000);
        return false;
      }
      const confirmed = confirmPostgresViewRebuild ? await confirmPostgresViewRebuild(buildPostgresViewRebuildRequest(viewPlan, source.name)) : false;
      if (!confirmed) {
        toast(postgresViewRebuildDeclinedMessage(), 5000);
        return false;
      }
      const rebuildSql = viewPlan.rebuildSql.join(";\n");
      // A rebuild drops and recreates the view, so it must pass the same production
      // write review as the ordinary source-save path below.
      const executeRebuild = async () => {
        if (!targetIsCurrent()) return false;
        const release = beginSourceSave(identity);
        try {
          // The production guard may hold the draft at a confirmation dialog, so the
          // executing phase starts here rather than before it.
          queryStore.setObjectSourceSaveStage(tab.id, "executing");
          await executeInTransaction(connectionId, database, viewPlan.rebuildSql, schema);
        } finally {
          release();
        }
        return targetIsCurrent();
      };
      const rebuilt = await executeWithProductionSqlGuard({
        connection,
        database,
        sql: rebuildSql,
        source: t("production.sourceObjectSource"),
        execute: executeRebuild,
      });
      if (!rebuilt) return false;
      if (tab.sql === sql) queryStore.markTabClean(tab);
      toast(t("objects.sourceSaved"), 2000);
      return true;
    }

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
    if (tab.sql === sql) queryStore.markTabClean(tab);
    if (draft) bindSavedDraft(queryStore, tab, source, draft.target, schema);
    toast(objectSourceSaveSuccessMessage(t("objects.sourceSaved"), result.operation), result.operation?.readback?.compilerMessages.length ? 6000 : 2000);
    return true;
  } catch (error: unknown) {
    // Oracle accepts the DDL and then reports compilation errors with line/column
    // numbers. They used to survive only as one line of toast text; keeping them on
    // the tab lets the editor list them, jump to the offending line and hand them to AI.
    if (error instanceof OracleRoutineWriteError && error.operation && targetIsCurrent() && tab.sql === sql) {
      const readback = error.operation.readback;
      const messages = [...(readback?.compilerMessages ?? []), ...(readback?.packageCompanion?.compilerMessages ?? [])];
      queryStore.setObjectSourceCompileErrors(tab.id, { name: source.name, objectType: source.objectType, messages });
    }
    const message = error && typeof error === "object" && "message" in error ? error.message : undefined;
    toast(t("objects.sourceSaveFailed", { message: message || String(error) }), 5000);
    return false;
  } finally {
    queryStore.setObjectSourceSaveStage(tab.id, undefined);
    await save?.dispose?.();
  }
}
