import type { ConnectionConfig, QueryTab } from "@/types/database";
import type { useQueryStore } from "@/stores/queryStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { assertSourceIdentity, beginSourceSave } from "@/lib/table/objectSourceIdentity";
import { buildExecutableObjectSourceStatements, objectSourceSaveSuccessMessage, prepareObjectSourceSave } from "@/lib/table/objectSourceEditor";
import { requestOracleTypeManagement } from "@/lib/table/oracleTypeManagementRequest";
import { abandonPendingOracleRoutineSave, oracleRoutineOperationVerified, oracleRoutineWriteErrorIsUnresolved, refreshPendingOracleRoutineSave, type OracleRoutineWriteError } from "@/lib/table/oracleRoutineWrite";
import { useOracleRoutineWriteRecoveryStore } from "@/stores/oracleRoutineWriteRecoveryStore";

interface ObjectSourceTabSaveContext {
  connection?: ConnectionConfig;
  queryStore: Pick<ReturnType<typeof useQueryStore>, "tabs" | "getObjectSourceIdentitySnapshot" | "markTabClean" | "runOracleTriggerSourceAction" | "refreshObjectSourceTab">;
  t: (key: string, values?: Record<string, unknown>) => string;
  toast: (message: string, duration?: number) => void;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (GaussDB M/B/MYSQL mode reports a backtick). */
  identifierQuote?: string;
  ensureConnected?: (connectionId: string) => Promise<void>;
}

function isOracleRoutineSource(databaseType: string, objectType: string): boolean {
  return (databaseType === "oracle" || databaseType === "oceanbase-oracle") && ["PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY"].includes(objectType);
}

async function handleUnresolvedOracleRoutineWrite(
  error: OracleRoutineWriteError,
  options: {
    connectionId: string;
    database: string;
    schema: string;
    name: string;
    kind: "PROCEDURE" | "FUNCTION" | "PACKAGE" | "PACKAGE_BODY";
    reloadSource?: () => void | Promise<void>;
    t: ObjectSourceTabSaveContext["t"];
    toast: ObjectSourceTabSaveContext["toast"];
  },
): Promise<void> {
  const input = {
    connectionId: options.connectionId,
    database: options.database,
    identity: { owner: options.schema, name: options.name, kind: options.kind },
  };
  let operation = error.operation;
  try {
    operation = (await refreshPendingOracleRoutineSave(input)) ?? operation;
  } catch {
    /* Keep the error's last known operation for the recovery dialog. */
  }
  const action = await useOracleRoutineWriteRecoveryStore().requestRecovery({
    error,
    input,
    operation,
    onReload: options.reloadSource,
  });
  if (action === "dismiss") return;
  if (action === "reload") {
    const current = operation;
    if (current && (oracleRoutineOperationVerified(current) || current.readback?.state === "verified")) {
      await abandonPendingOracleRoutineSave(input);
      options.toast(options.t("objects.routineWriteRecoveryClearedAfterVerified"), 4000);
    }
    await options.reloadSource?.();
    return;
  }
  await abandonPendingOracleRoutineSave(input);
  options.toast(options.t("objects.routineWriteRecoveryAbandoned"), 4000);
}

/** App's source-tab Save/Save-and-close handler, including confirmation and clean timing. */
export async function saveObjectSourceTab(tab: QueryTab, { connection, queryStore, t, toast, identifierQuote, ensureConnected }: ObjectSourceTabSaveContext): Promise<boolean> {
  const source = tab.objectSource;
  if (!connection || !source) return false;
  let save: Awaited<ReturnType<typeof prepareObjectSourceSave>> | undefined;

  try {
    const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection.db_type;
    if (isOracleFamilyTypeSource(databaseType, source.objectType)) {
      if (!tab.typeSourceEditing && (!tab.typeManagementDraft || tab.typeManagementDraft.state === "complete")) return false;
      if (!tab.typeManagementDraft || tab.typeManagementDraft.state === "complete") assertSourceIdentity(queryStore.getObjectSourceIdentitySnapshot(tab)!);
      const { connectionId, database, sql } = tab;
      const owner = source.schema || tab.schema || database;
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
    const { connectionId, database } = tab;
    const schema = source.schema || tab.schema || database;
    const sql = tab.sql;
    if (source.objectType === "TRIGGER" && ["oracle", "oceanbase-oracle", "dameng"].includes(databaseType)) return await queryStore.runOracleTriggerSourceAction(tab.id);
    if (isOracleRoutineSource(databaseType, source.objectType)) await ensureConnected?.(connectionId);
    const statements = await buildExecutableObjectSourceStatements({ databaseType, objectType: source.objectType, schema, name: source.name, source: sql, identifierQuote });
    save = await prepareObjectSourceSave(connectionId, database, databaseType, statements, schema, { objectType: source.objectType, name: source.name });
    const preparedSave = save;
    const targetIsCurrent = () => queryStore.tabs.includes(tab) && tab.objectSource === source && tab.connectionId === connectionId && tab.database === database && (source.schema || tab.schema || database) === schema;
    const execute = async () => {
      if (!targetIsCurrent()) return;
      const release = beginSourceSave(identity);
      try {
        return { operation: await preparedSave() };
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
    toast(objectSourceSaveSuccessMessage(t("objects.sourceSaved"), result.operation), result.operation?.readback?.compilerMessages.length ? 6000 : 2000);
    return true;
  } catch (error: unknown) {
    const sourceMeta = tab.objectSource;
    const databaseType = connection ? (effectiveDatabaseTypeForConnection(connection) ?? connection.db_type) : "";
    if (sourceMeta && isOracleRoutineSource(databaseType, sourceMeta.objectType) && oracleRoutineWriteErrorIsUnresolved(error)) {
      await handleUnresolvedOracleRoutineWrite(error, {
        connectionId: tab.connectionId,
        database: tab.database,
        schema: sourceMeta.schema || tab.schema || tab.database,
        name: sourceMeta.name,
        kind: sourceMeta.objectType as "PROCEDURE" | "FUNCTION" | "PACKAGE" | "PACKAGE_BODY",
        reloadSource: () => {
          queryStore.refreshObjectSourceTab(tab.id);
        },
        t,
        toast,
      });
      return false;
    }
    const message = error && typeof error === "object" && "message" in error ? error.message : undefined;
    toast(t("objects.sourceSaveFailed", { message: message || String(error) }), 5000);
    return false;
  } finally {
    await save?.dispose?.();
  }
}
