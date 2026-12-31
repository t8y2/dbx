import * as api from "@/lib/backend/api";
import { appendDebugLog } from "@/lib/backend/debugLog";
import i18n from "@/i18n";
import { joinExportedDdls } from "@/lib/export/ddlExport";
import { resolveMetadataColumnName } from "@/lib/sql/sqlAnalysis";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { connectionObjectTreeNodeSchema, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { columnAddDdlPreviewDraft } from "@/lib/table/tableStructureEditorSql";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import { useConnectionStore } from "@/stores/connectionStore";
import type { DdlViewerColumn } from "@/types/database";
import { metadataLoadBudgetMs, waitForMetadata } from "./metadataLoadBudget";
import { loadObjectDdl, type ObjectDdlRequest } from "./objectDdlCache";
import { loadTableColumns } from "./tableMetadataCache";

function hasIntervalPartitionClause(ddl: string): boolean {
  const tokens = tokenizeSqlSemantic(ddl, "postgres", { nestedBlockComments: true }).filter((token) => token.depth === 0 && token.kind !== "comment");
  return tokens.some(
    (token, index) =>
      token.normalized === "partition" &&
      tokens
        .slice(index, index + 7)
        .map((item) => item.normalized)
        .join(" ") === "partition by range ( ) interval (",
  );
}

export async function loadDdlViewerSource(request: ObjectDdlRequest, options: { force?: boolean; column?: DdlViewerColumn; waitForRead?: <T>(promise: Promise<T>) => Promise<T> }): Promise<string> {
  const store = useConnectionStore();
  const config = store.getConfig(request.connectionId);
  if (!options.column) {
    const wait = options.waitForRead ?? (<T>(promise: Promise<T>) => waitForMetadata(promise, metadataLoadBudgetMs(request.queryTimeoutSecs)));
    const { ddl } = await wait(loadObjectDdl(request, { force: options.force }));
    const opengaussFamily = config?.db_type === "opengauss" || config?.db_type === "gaussdb" || config?.driver_profile === "opengauss" || config?.driver_profile === "gaussdb";
    if (!opengaussFamily || request.objectType || request.exactIdentity || !request.schema || !hasIntervalPartitionClause(ddl)) return ddl;
    try {
      const snapshot = await wait(api.getOpenGaussIntervalPartitionSnapshot(request.connectionId, request.database, request.schema, request.tableName));
      // An older backend can ignore the opt-in and return the executable DDL.
      return snapshot && snapshot.split("\n").every((line) => line.startsWith("-- ")) ? ddl + "\n" + snapshot : ddl;
    } catch (error) {
      appendDebugLog("debug", "[DBX][ddl-viewer:partition-snapshot-unavailable]", { error: String(error) });
      return ddl;
    }
  }

  const databaseType = effectiveDatabaseTypeForConnection(config);
  const schema = connectionObjectTreeNodeSchema(config, request.database, request.explicitOwner);
  await store.ensureConnected(request.connectionId);
  const { columns } = await loadTableColumns({
    connectionId: request.connectionId,
    database: request.database,
    schema,
    catalog: request.catalog,
    tableName: request.tableName,
    databaseType: databaseType ?? "",
    driverProfile: config?.driver_profile,
    force: options.force,
  });
  appendDebugLog("info", "[DBX][ddl-viewer:column-metadata]", { foundColumns: columns.length, forced: options.force === true });
  const name = resolveMetadataColumnName(
    databaseType ?? "",
    options.column.name,
    options.column.quoted,
    columns.map((column) => column.name),
  );
  const column = columns.find((candidate) => candidate.name === name);
  if (!column) {
    appendDebugLog("warn", "[DBX][ddl-viewer:column-not-found]");
    throw new Error(i18n.global.t("grid.noColumnsFound"));
  }
  const [draft] = createColumnDrafts([column], databaseType);
  const identifierQuote = databaseType === "kingbase" ? ((await store.ensureConnectionIdentifierQuote?.(request.connectionId, request.database)) ?? store.connectionIdentifierQuote?.(request.connectionId)) : store.connectionIdentifierQuote?.(request.connectionId);
  const result = await api.buildSingleColumnAlterSql({
    databaseType,
    driverProfile: config?.driver_profile,
    identifierQuote,
    schema,
    tableName: request.tableName,
    column: columnAddDdlPreviewDraft(draft!),
  });
  const ddl = joinExportedDdls(result.statements);
  if (!ddl) {
    appendDebugLog("warn", "[DBX][ddl-viewer:column-ddl-empty]", { warnings: result.warnings.length });
    throw new Error(result.warnings.join("\n") || i18n.global.t("customType.ddl.empty"));
  }
  appendDebugLog("info", "[DBX][ddl-viewer:column-ready]", { statements: result.statements.length });
  return ddl;
}
