import type { ConnectionConfig, QueryTab } from "@/types/database";
import type { useQueryStore } from "@/stores/queryStore";
import { executeBatch } from "@/lib/backend/api";
import { isNativeMysqlTableConnection } from "@/lib/table/mysqlTableOpen";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { assertSourceIdentity, beginSourceSave } from "@/lib/table/objectSourceIdentity";
import { buildExecutableObjectSourceStatements, buildNewObjectSourceStatements, type NewObjectSourceStatements, objectSourceSaveSuccessMessage, prepareObjectSourceSave } from "@/lib/table/objectSourceEditor";
import { requestOracleTypeManagement } from "@/lib/table/oracleTypeManagementRequest";
import { diffPackageBody } from "@/lib/table/packageBodyConsistency";
import * as api from "@/lib/backend/api";
import { OracleRoutineWriteError } from "@/lib/table/oracleRoutineWrite";

/** 瀚高保存包体前，比对包声明与包体的子程序差异，只提示不阻塞保存。 */
async function packageBodyMismatchWarning(params: { databaseType: string; objectType: string; connectionId: string; database: string; schema: string; name: string; bodySource: string; t: (key: string, values?: Record<string, unknown>) => string }): Promise<string | undefined> {
  if (params.databaseType !== "highgo" || params.objectType !== "PACKAGE_BODY") return undefined;
  try {
    const spec = await api.getObjectSource(params.connectionId, params.database, params.schema, params.name, "PACKAGE");
    const mismatch = diffPackageBody(spec.source ?? "", params.bodySource);
    const parts: string[] = [];
    if (mismatch.missingInSpec.length) {
      parts.push(params.t("objects.packageBodyNotInSpec", { names: mismatch.missingInSpec.join(", ") }));
    }
    if (mismatch.missingInBody.length) {
      parts.push(params.t("objects.packageSpecNotInBody", { names: mismatch.missingInBody.join(", ") }));
    }
    return parts.length ? parts.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

interface ObjectSourceTabSaveContext {
  connection?: ConnectionConfig;
  queryStore: Pick<ReturnType<typeof useQueryStore>, "tabs" | "getObjectSourceIdentitySnapshot" | "recordTabSavedSql" | "setObjectSource" | "runOracleTriggerSourceAction" | "setObjectSourceSaveStage" | "setObjectSourceCompileErrors">;
  t: (key: string, values?: Record<string, unknown>) => string;
  toast: (message: string, duration?: number) => void;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (GaussDB M/B/MYSQL mode reports a backtick). */
  identifierQuote?: string;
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
  const editorRevision = tab.objectSourceEditorRevision ?? 0;
  const targetIsCurrent = () => queryStore.tabs.includes(tab) && tab.objectSource === source && tab.connectionId === connectionId && tab.database === database && (source.schema || tab.schema || database) === schema;
  const editorIsCurrent = () => targetIsCurrent() && tab.sql === sql && (tab.objectSourceEditorRevision ?? 0) === editorRevision;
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
    const packageBodyWarning = await packageBodyMismatchWarning({
      databaseType,
      objectType: source.objectType,
      connectionId,
      database,
      schema,
      name: source.name,
      bodySource: sql,
      t,
    });
    if (packageBodyWarning) toast(packageBodyWarning, 8000);
    const statementInput = { databaseType, objectType: source.objectType, schema, name: source.name, source: sql, identifierQuote };
    // A draft has no object in the database yet: it only creates. The backend reports which
    // object that will be, so the tab can bind itself to it once the DDL is committed.
    const draft = source.draft ? await buildNewObjectSourceStatements(statementInput) : undefined;
    const statements = draft ? draft.statements : await buildExecutableObjectSourceStatements(statementInput);
    queryStore.setObjectSourceSaveStage(tab.id, "preparing");
    const executable = statements.filter((sql) => sql.trim());
    if (!draft && source.objectType === "PROCEDURE" && executable.length > 1 && isNativeMysqlTableConnection(connection, databaseType)) {
      // 保留校验、清理和替换的原始语句边界。后端按序执行并在首错停止，MySQL DDL 不请求事务回滚。
      save = async () => {
        await executeBatch(connectionId, database, executable, schema, undefined, false);
        return undefined;
      };
    } else {
      save = await prepareObjectSourceSave(connectionId, database, databaseType, statements, schema, { objectType: source.objectType, name: source.name });
    }
    const preparedSave = save;
    const execute = async () => {
      if (!editorIsCurrent()) return;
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
    const executableSql = executable.join(";\n");
    let result;
    if (executableSql.trim()) result = await executeWithProductionSqlGuard({ connection, database, sql: executableSql, source: t("production.sourceObjectSource"), execute });
    else result = await execute();
    if (!result || !targetIsCurrent()) return false;
    // Binding a newly created routine changes the source identity we just checked.
    const savedCurrentRevision = editorIsCurrent();
    if (draft) bindSavedDraft(queryStore, tab, source, draft.target, schema);
    toast(objectSourceSaveSuccessMessage(t("objects.sourceSaved"), result.operation), result.operation?.readback?.compilerMessages.length ? 6000 : 2000);
    queryStore.recordTabSavedSql(tab, sql);
    return savedCurrentRevision;
  } catch (error: unknown) {
    // Oracle accepts the DDL and then reports compilation errors with line/column
    // numbers. They used to survive only as one line of toast text; keeping them on
    // the tab lets the editor list them, jump to the offending line and hand them to AI.
    if (error instanceof OracleRoutineWriteError && error.matchesDraft && error.operation?.lifecycle === "terminal" && error.operation.acknowledged && editorIsCurrent()) {
      const readback = error.operation.readback;
      // INVALID can also describe a different definition saved concurrently.
      const reported = [readback, readback?.packageCompanion].find((item) => item?.state === "invalid" && item.definitionMatches === true && item.identity.owner === schema && item.identity.name === source.name && item.identity.kind === source.objectType);
      if (reported?.compilerMessages.length) {
        const messages = reported.compilerMessages;
        queryStore.setObjectSourceCompileErrors(tab.id, { name: source.name, objectType: source.objectType, editorRevision, messages });
        if (reported === readback && !readback.packageCompanion?.compilerMessages.length && messages.some((message) => message.attribute === "ERROR")) return false;
      }
    }
    const message = error && typeof error === "object" && "message" in error ? error.message : undefined;
    toast(t("objects.sourceSaveFailed", { message: message || String(error) }), 5000);
    return false;
  } finally {
    queryStore.setObjectSourceSaveStage(tab.id, undefined);
    await save?.dispose?.();
  }
}
