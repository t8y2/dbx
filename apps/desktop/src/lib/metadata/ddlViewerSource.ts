import * as api from "@/lib/backend/api";
import { appendDebugLog } from "@/lib/backend/debugLog";
import i18n from "@/i18n";
import { joinExportedDdls } from "@/lib/export/ddlExport";
import { resolveMetadataColumnName } from "@/lib/sql/sqlAnalysis";
import { connectionObjectTreeNodeSchema, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { columnAddDdlPreviewDraft } from "@/lib/table/tableStructureEditorSql";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import { useConnectionStore } from "@/stores/connectionStore";
import type { DdlViewerColumn } from "@/types/database";
import { loadObjectDdl, type ObjectDdlRequest } from "./objectDdlCache";
import { loadTableColumns } from "./tableMetadataCache";

export async function loadDdlViewerSource(request: ObjectDdlRequest, options: { force?: boolean; column?: DdlViewerColumn }): Promise<string> {
  if (!options.column) return (await loadObjectDdl(request, { force: options.force })).ddl;

  const store = useConnectionStore();
  const config = store.getConfig(request.connectionId);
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
