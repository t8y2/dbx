import { mongoCollectionStructurePreview, mongoCollectionTableTypeFromNode } from "@/lib/sidebar/mongoCollectionMutation";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { applyTableDdlPreviewPreferences } from "@/lib/sql/ddlDisplay";
import { shouldExportPortableDdl } from "@/lib/sql/ddlPreferences";
import { ddlTextPreferencesFrom } from "@/lib/sql/ddlTextPreferences";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { structurePreviewDdlPreferences } from "@/components/sidebar/sidebarTreeDialogState";
import { watch, createApp, getCurrentScope, onScopeDispose, type ShallowRef } from "vue";
import { useI18n } from "vue-i18n";
import i18n from "@/i18n";
import { useExportTracker, type ExportTask } from "@/composables/useExportTracker";
import { useToast } from "@/composables/useToast";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { ColumnInfo, ObjectSourceKind, TreeNode, TreeNodeType } from "@/types/database";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { copyToClipboard } from "@/lib/common/clipboard";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { gaussdbMTypeDisplayName } from "@/lib/table/postgresDataTypeHelp";
import { displayColumnDataType } from "@/lib/database/postgresTypeDisplay";
import { joinExportedDdls } from "@/lib/export/ddlExport";
import { promptExportSavePath } from "@/lib/export/exportPath";
import { notifyExportComplete } from "@/lib/export/exportReveal";
import { translateBackendError } from "@/i18n/backend-errors";
import { sidebarMongoCollectionExportTargets, sidebarStructureExportTargets, sidebarTableDataExportTargets } from "@/lib/sidebar/sidebarExportRuntime";
import { fetchTableDataForExport, skipMySqlViewExportCount, supportsExportReadBatches, TABLE_DATA_EXPORT_PAGE_SIZE } from "@/lib/table/tableDataExport";
import { dropsSchemaQualifier } from "@/lib/table/tableSelectSql";
import XlsxHeaderDialog from "@/components/export/XlsxHeaderDialog.vue";
import { buildXlsxHeaderOverrides, hasXlsxHeaderComments, xlsxBigintAsTextArgument, xlsxHeaderUsesCommentRows, type XlsxExportOptions, type XlsxHeaderMode } from "@/lib/export/xlsxHeader";
import {
  isLoadingStructurePreview,
  showStructureDocCopyDialog,
  showStructurePreviewDialog,
  structureDocCopyText,
  structureDocCopyTitle,
  structurePreviewDefaultFileName,
  structurePreviewError,
  structurePreviewSql,
  structurePreviewTitle,
  structurePreviewDdlStorageType,
} from "@/components/sidebar/sidebarTreeDialogState";
import { csvExportMode, type CsvExportMode } from "@/lib/export/csvQuoteMode";
import { csvNullLiteralForMode } from "@/lib/export/csvNullMode";
import { sanitizeExportBaseName } from "@/lib/export/saveTextFile";
import { showSqlInsertModeDialog, type SqlInsertDialect, type SqlInsertMode } from "@/lib/export/sqlInsertMode";
import { normalizeTableExportConcurrency } from "@/lib/export/exportReadOptions";
import { uuid } from "@/lib/common/utils";
import { getDefaultExportExecutionMode } from "@/lib/export/exportExecutionMode";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { SnapshotCompletionError } from "@/lib/export/snapshotCompletion";
import type { ManualExportMode } from "@/lib/export/manualExportQueue";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { buildTableStructureCopyText, type TableStructureCopyFormat, type TableStructureCopyTarget } from "@/lib/table/tableStructureCopy";

type TableExportSource = Partial<Pick<TreeNode, "type">> & Pick<TreeNode, "id" | "label" | "schema" | "catalog" | "tableType"> & { connectionId: string; database: string };

type MongoExportSource = { connectionId: string; database: string; collection: string };
type MongoCollectionExportFormat = api.MongoExportFormat | "bsonGzip";

type SidebarTreeExportRuntimeOptions = {
  connectionStore: ReturnType<typeof useConnectionStore>;
  settingsStore: ReturnType<typeof useSettingsStore>;
} & ({ activeNode: ShallowRef<TreeNode>; acceptedSelectionIds: () => readonly string[] | null } | { selectedTables: () => TableExportSource[] });

interface SidebarTableExportTarget {
  nodeId: string;
  connectionId: string;
  database: string;
  schema?: string;
  metadataSchema: string;
  catalog?: string;
  tableName: string;
  tableType?: string;
  skipCount: boolean;
  databaseType: ReturnType<typeof effectiveDatabaseTypeForConnection>;
  loadColumnMetadata: boolean;
  identifierQuote?: string;
  batchSize: number;
  rowLimit: number | null;
  csvWithoutBom: boolean;
  csvQuoteMode: CsvExportMode;
  /** 导出 CSV 时 NULL 的字面量；空串表示关闭（旧行为）。 */
  nullLiteral: string;
  primaryKeyMode: api.TableExportRequest["primaryKeyMode"];
  omitDatabaseQualifier: boolean;
  dateTimeFormat?: string;
  connectionFingerprint: string;
  connectionType: string;
  queryTimeoutSecs?: number;
  fileNameBase?: string;
}

function tableExportTargetCacheKey(target: Pick<SidebarTableExportTarget, "nodeId">): string {
  return target.nodeId;
}

function tableExportSelectionKey(target: SidebarTableExportTarget): string {
  return JSON.stringify([target.nodeId, target.connectionId, target.database, target.schema, target.catalog, target.tableName]);
}

/**
 * Batch exports share one output directory, so same-name tables from different
 * schemas would silently overwrite each other. Qualify colliding names with
 * their schema and fall back to numeric suffixes for remaining collisions.
 */
function applyTableExportFileBaseNames(targets: readonly SidebarTableExportTarget[]): void {
  if (targets.length < 2) return;
  const tableNameCounts = new Map<string, number>();
  for (const target of targets) tableNameCounts.set(target.tableName, (tableNameCounts.get(target.tableName) ?? 0) + 1);

  const usedNames = new Set<string>();
  for (const target of targets) {
    const qualified = (tableNameCounts.get(target.tableName) ?? 0) > 1 && target.schema ? `${target.schema}.${target.tableName}` : target.tableName;
    const base = sanitizeExportBaseName(qualified) || "table";
    let name = base;
    let suffix = 2;
    while (usedNames.has(name.normalize().toLowerCase())) name = `${base}-${suffix++}`;
    usedNames.add(name.normalize().toLowerCase());
    target.fileNameBase = name;
  }
}

interface ExportTableDataOptions {
  bigintAsText?: boolean;
  columnInfos?: ColumnInfo[];
  headerMode?: XlsxHeaderMode;
  autoFilter?: boolean;
  outputDirectory?: string;
  suppressDoneToast?: boolean;
  insertDialect?: SqlInsertDialect;
  insertMode?: SqlInsertMode;
  operation?: {
    outputPath: string;
    task?: ExportTask;
    check: () => void;
    read: <T>(request: () => Promise<T>, cleanup?: boolean) => Promise<T>;
    setActive: (task: ExportTask, cancel: (() => Promise<void>) | undefined) => void;
  };
}

function joinExportFilePath(directory: string, fileName: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  return directory.endsWith(separator) ? `${directory}${fileName}` : `${directory}${separator}${fileName}`;
}

export function useSidebarTreeExportRuntime(options: SidebarTreeExportRuntimeOptions) {
  const { t } = useI18n();
  const { toast } = useToast();
  const tracker = useExportTracker();
  const { addTask: addExportTask, updateTableExportTask } = tracker;
  const { connectionStore, settingsStore } = options;

  async function saveFileContent(content: string, defaultFileName: string, filterName: string, filterExt: string) {
    if (isTauriRuntime()) {
      const { writeTextFile } = await import("@tauri-apps/plugin-fs");
      const path = await promptExportSavePath({
        defaultFileName,
        filters: [{ name: filterName, extensions: [filterExt] }],
        preferredPath: settingsStore.editorSettings.preferredExportPath,
      });
      if (path) await writeTextFile(path, content);
      return;
    }

    const blob = new Blob([content], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = defaultFileName;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function tableDdlObjectTypeForNode(type: TreeNodeType): ObjectSourceKind | undefined {
    if (type === "view") return "VIEW";
    if (type === "materialized_view") return "MATERIALIZED_VIEW";
    return undefined;
  }

  function structureExportTargets(): Array<TreeNode & { connectionId: string; database: string }> {
    if (!("activeNode" in options)) return [];
    return sidebarStructureExportTargets(options.activeNode.value, connectionStore.treeNodes, options.acceptedSelectionIds() ?? connectionStore.selectedTreeNodeIds);
  }

  function tableDataExportTargets(): TableExportSource[] {
    if ("selectedTables" in options) return options.selectedTables();
    return sidebarTableDataExportTargets(options.activeNode.value, connectionStore.treeNodes, options.acceptedSelectionIds() ?? connectionStore.selectedTreeNodeIds);
  }

  let structureSource: Array<{ ddl: string; databaseType: ReturnType<typeof effectiveDatabaseTypeForConnection>; schema?: string; identifierQuote?: string }> = [];
  let structureTargets: ReturnType<typeof structureExportTargets> = [];
  let structureRequestId = 0;
  let requestedPreferences = structurePreviewDdlPreferences.value;
  function invalidateStructureRequest() {
    structureRequestId++;
    structureSource = [];
    structureTargets = [];
    isLoadingStructurePreview.value = false;
  }
  function renderStructurePreview() {
    structurePreviewSql.value = joinExportedDdls(
      structureSource.map(({ ddl, databaseType, schema, identifierQuote }) =>
        applyTableDdlPreviewPreferences(ddl, databaseType, structurePreviewDdlPreferences.value, {
          dialect: sqlFormatDialectForDbType(databaseType),
          schema,
          quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
          identifierQuote,
        }),
      ),
    );
  }
  if ("activeNode" in options) {
    watch(
      showStructurePreviewDialog,
      (visible) => {
        if (!visible) invalidateStructureRequest();
      },
      { flush: "sync" },
    );
    if (getCurrentScope()) onScopeDispose(invalidateStructureRequest);
    watch([() => structurePreviewDdlPreferences.value.includeDdlStorage, () => structurePreviewDdlPreferences.value.separateDdlIndexes, () => structurePreviewDdlPreferences.value.compactDdlSql, () => structurePreviewDdlPreferences.value.includeDdlSchema], ([includeStorage, separateIndexes]) => {
      if (!showStructurePreviewDialog.value || !structureTargets.length) return;
      // Opening the dialog also seeds the switches. Compare with the request already in flight.
      const storageChanged = includeStorage !== requestedPreferences.includeDdlStorage;
      const indexesChanged = separateIndexes !== requestedPreferences.separateDdlIndexes;
      const reloadOracleTable = (storageChanged || indexesChanged) && structureTargets.some((target) => target.type === "table" && effectiveDatabaseTypeForConnection(connectionStore.getConfig(target.connectionId)) === "oracle");
      if (reloadOracleTable || indexesChanged) {
        void loadStructurePreview(structureTargets, reloadOracleTable);
      } else if (structureSource.length) {
        renderStructurePreview();
      }
    });
  }

  async function exportStructure() {
    await loadStructurePreview(structureExportTargets());
  }

  async function exportMongoStructure(node: TreeNode) {
    const { connectionId, database, label } = node;
    if (node.type !== "mongo-collection" || !connectionId || !database || !label) return;
    invalidateStructureRequest();
    const requestId = structureRequestId;
    isLoadingStructurePreview.value = true;
    structurePreviewDdlStorageType.value = undefined;
    structurePreviewError.value = "";
    structurePreviewSql.value = "";
    structurePreviewTitle.value = t("contextMenu.exportStructurePreviewTitle", { name: label });
    structurePreviewDefaultFileName.value = `${sanitizeExportBaseName(label)}.js`;
    showStructurePreviewDialog.value = true;
    try {
      await connectionStore.ensureConnected(connectionId);
      if (requestId !== structureRequestId) return;
      const result = await api.mongoRunCommand(connectionId, database, JSON.stringify({ listCollections: 1, filter: { name: label }, nameOnly: false }));
      if (requestId !== structureRequestId) return;
      const indexes = mongoCollectionTableTypeFromNode(node) === "VIEW" ? [] : await api.mongoListIndexSpecs(connectionId, database, label);
      if (requestId !== structureRequestId) return;
      const script = mongoCollectionStructurePreview(database, label, result.extended_documents?.[0] ?? result.documents[0], indexes);
      if (script) structurePreviewSql.value = script;
      else structurePreviewError.value = t("contextMenu.mongoStructureUnavailable");
    } catch (error) {
      if (requestId === structureRequestId) structurePreviewError.value = translateBackendError(t, error);
    } finally {
      if (requestId === structureRequestId) isLoadingStructurePreview.value = false;
    }
  }

  function structurePreviewOptionType(types: Array<ReturnType<typeof effectiveDatabaseTypeForConnection>>) {
    return types.find(supportsDdlStoragePreference) ?? types.find(supportsDdlSchemaPreference);
  }

  async function loadStructurePreview(targets: ReturnType<typeof structureExportTargets>, reloadOracleTable = false) {
    if (!targets.length) return;
    const sameTargets =
      targets.length === structureTargets.length &&
      targets.every((target, index) => {
        const previous = structureTargets[index];
        return previous && target.connectionId === previous.connectionId && target.database === previous.database && target.schema === previous.schema && target.catalog === previous.catalog && target.type === previous.type && target.label === previous.label;
      });
    structureTargets = targets.map((target) => ({ ...target }));
    // A new preview session starts from the editor defaults; a re-render keeps the switches as they are.
    if (!sameTargets) structurePreviewDdlPreferences.value = ddlTextPreferencesFrom(settingsStore.editorSettings);
    requestedPreferences = { ...structurePreviewDdlPreferences.value };
    const { includeDdlStorage, separateDdlIndexes: separateIndexes } = requestedPreferences;
    const requestId = ++structureRequestId;
    const requestSource: typeof structureSource = [];
    isLoadingStructurePreview.value = true;
    structurePreviewError.value = "";
    if (!sameTargets || reloadOracleTable) {
      structurePreviewSql.value = "";
      structureSource = [];
    }
    structurePreviewDdlStorageType.value = structurePreviewOptionType(targets.map((target) => effectiveDatabaseTypeForConnection(connectionStore.getConfig(target.connectionId))));
    structurePreviewTitle.value = targets.length === 1 ? t("contextMenu.exportStructurePreviewTitle", { name: targets[0]!.label }) : t("contextMenu.exportStructurePreviewTitleMultiple", { count: targets.length });
    structurePreviewDefaultFileName.value = targets.length === 1 ? `${targets[0]!.label}.sql` : "structures.sql";
    showStructurePreviewDialog.value = true;
    try {
      for (const target of targets) {
        await connectionStore.ensureConnected(target.connectionId);
        if (requestId !== structureRequestId) return;
        const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(target.connectionId));
        const indexOptions: [boolean?, boolean?, string?] = supportsDdlStoragePreference(databaseType) && separateIndexes ? [undefined, true, target.schema || undefined] : [];
        const portable = shouldExportPortableDdl(databaseType, target.type === "table", includeDdlStorage);
        const ddl = await api.getTableDdl(target.connectionId, target.database, target.schema || target.database, target.label, tableDdlObjectTypeForNode(target.type), target.catalog, portable, ...indexOptions);
        if (requestId !== structureRequestId) return;
        requestSource.push({ ddl, databaseType, schema: target.schema || undefined, identifierQuote: connectionStore.connectionIdentifierQuote?.(target.connectionId) });
      }
      structureSource = requestSource;
      structurePreviewDdlStorageType.value = structurePreviewOptionType(requestSource.map(({ databaseType }) => databaseType));
      renderStructurePreview();
    } catch (error: any) {
      if (requestId !== structureRequestId) return;
      if (!reloadOracleTable && requestSource.length) {
        structureSource = requestSource;
        renderStructurePreview();
      }
      structurePreviewError.value = error?.message || String(error);
      console.error("Export structure failed:", error);
    } finally {
      if (requestId === structureRequestId) isLoadingStructurePreview.value = false;
    }
  }

  function structureTargetName(target: TreeNode): string {
    return target.schema ? `${target.schema}.${target.label}` : target.label;
  }

  async function tableColumnsForStructureCopy(target: TreeNode & { connectionId: string; database: string }): Promise<ColumnInfo[]> {
    await connectionStore.ensureConnected(target.connectionId);
    return api.getColumns(target.connectionId, target.database, target.schema || target.database, target.label);
  }

  async function buildStructureCopyText(format: TableStructureCopyFormat): Promise<string> {
    const targets = structureExportTargets();
    const copyTargets: TableStructureCopyTarget[] = [];
    for (const target of targets) {
      const config = connectionStore.getConfig(target.connectionId);
      const databaseType = effectiveDatabaseTypeForConnection(config);
      const isGaussdbM = databaseType === "gaussdb" && config?.driver_profile?.toLowerCase() === "gaussdb-m";
      copyTargets.push({
        name: structureTargetName(target),
        columns: await tableColumnsForStructureCopy(target),
        columnType: (column) => (isGaussdbM && column.data_type ? gaussdbMTypeDisplayName(column.data_type) : displayColumnDataType(databaseType, column.data_type)),
      });
    }
    return buildTableStructureCopyText(format, copyTargets, t);
  }

  async function copyStructureAs(format: TableStructureCopyFormat) {
    let text = "";
    try {
      text = await buildStructureCopyText(format);
      if (!text) return;
      await copyToClipboard(text);
      toast(t("contextMenu.structureDocCopied"), 2000);
    } catch (error: any) {
      if (text) {
        structureDocCopyText.value = text;
        structureDocCopyTitle.value = format === "tsv" ? t("contextMenu.copyStructureAsTsv") : t("contextMenu.copyStructureAsMarkdown");
        showStructureDocCopyDialog.value = true;
        return;
      }
      toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
    }
  }

  async function copyStructureDocText() {
    if (!structureDocCopyText.value) return;
    try {
      await copyToClipboard(structureDocCopyText.value);
      toast(t("contextMenu.structureDocCopied"), 2000);
    } catch (error: any) {
      toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
    }
  }

  function selectTextareaContent(event: FocusEvent) {
    if (event.target instanceof HTMLTextAreaElement) event.target.select();
  }

  async function copyStructurePreview() {
    if (!structurePreviewSql.value) return;
    try {
      await copyToClipboard(structurePreviewSql.value);
      toast(t("contextMenu.exportStructureCopied"), 2000);
    } catch (error: any) {
      toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
    }
  }

  async function saveStructurePreview() {
    if (!structurePreviewSql.value) return;
    try {
      const mongo = structurePreviewDefaultFileName.value.endsWith(".js");
      await saveFileContent(structurePreviewSql.value, structurePreviewDefaultFileName.value, mongo ? "JavaScript" : "SQL", mongo ? "js" : "sql");
      toast(t("grid.exported"));
    } catch (error: any) {
      toast(t("grid.exportFailed", { message: error?.message || String(error) }), 5000);
    }
  }

  async function pickTableExportDirectory(): Promise<string | null> {
    if (!isTauriRuntime()) return "";
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({ directory: true, multiple: false, title: t("contextMenu.exportDataSelectDirectory") });
    return typeof selected === "string" ? selected : null;
  }

  function exportFilterName(format: string): string {
    if (format === "csv") return "CSV";
    if (format === "json") return "JSON";
    if (format === "ndjson") return "NDJSON";
    if (format === "bson" || format === "bson.gz") return "MongoDB BSON dump";
    if (format === "js") return "MongoDB JavaScript (mongosh)";
    if (format === "xlsx") return "Excel";
    return "SQL";
  }

  async function resolveExportOutputPath(fileNameBase: string, format: string, outputDirectory?: string): Promise<string | null> {
    const fileName = `${fileNameBase}.${format}`;
    if (outputDirectory !== undefined) {
      return outputDirectory ? joinExportFilePath(outputDirectory, fileName) : fileName;
    }
    if (isTauriRuntime()) {
      const path = await promptExportSavePath({
        defaultFileName: fileName,
        filters: [{ name: exportFilterName(format), extensions: [format === "bson.gz" ? "gz" : format] }],
        preferredPath: settingsStore.editorSettings.preferredExportPath,
      });
      return path ? String(path) : null;
    }
    return fileName;
  }

  async function resolveTableExportOutputPath(target: SidebarTableExportTarget, format: string, outputDirectory?: string): Promise<string | null> {
    return resolveExportOutputPath(target.fileNameBase ?? target.tableName, format, outputDirectory);
  }

  async function exportDataLegacyForTarget(target: SidebarTableExportTarget, outputDirectory?: string, suppressDoneToast = false, operation?: ExportTableDataOptions["operation"]) {
    const { connectionId, database } = target;
    const config = connectionStore.getConfig(connectionId);
    if (!config && !operation) return false;

    let task = operation?.task;
    try {
      operation?.check();
      await connectionStore.ensureConnected(connectionId);
      operation?.check();
      if (operation) {
        task = operation.task ?? addExportTask(target.tableName, "json", operation.outputPath);
        operation.setActive(task, undefined);
      }
      const read: NonNullable<ExportTableDataOptions["operation"]>["read"] = operation?.read ?? (<T>(request: () => Promise<T>) => request());
      const connectionType = operation ? target.connectionType : config!.db_type;
      const queryColumns = connectionType === "neo4j" ? (await read(() => api.getColumns(connectionId, database, target.metadataSchema, target.tableName, target.catalog))).map((column) => column.name) : undefined;
      const useAgentCursor = connectionType === "cassandra";
      const clientSessionId = useAgentCursor ? `table-export:${uuid()}` : undefined;
      const result = await fetchTableDataForExport({
        databaseType: target.databaseType,
        identifierQuote: target.identifierQuote,
        schema: target.schema,
        tableName: target.tableName,
        tableType: target.tableType,
        columns: queryColumns,
        pageSize: target.batchSize,
        rowLimit: target.rowLimit,
        useAgentCursor,
        executePage: async (sql, cursorOptions) => {
          const result = await read(() =>
            cursorOptions ? api.executeQuery(connectionId, database, sql, undefined, undefined, { ...cursorOptions, clientSessionId, catalog: target.catalog, timeoutSecs: operation ? target.queryTimeoutSecs : config!.query_timeout_secs }) : api.executeQuery(connectionId, database, sql),
          );
          if (operation) {
            if (result.execution_error) throw new SnapshotCompletionError(result.error?.operationOutcome === "not_started" ? "failed" : "unknown", translateBackendError(t, result.error ?? String(result.rows[0]?.[0] ?? "Query failed")));
            if (result.large_value_cells?.length || result.truncated) throw new SnapshotCompletionError("failed", "Incomplete table export result");
          }
          return result;
        },
        closeCursor: useAgentCursor
          ? async (sessionId) => {
              try {
                if (sessionId) await read(() => api.closeQuerySession(connectionId, database, sessionId, clientSessionId, target.catalog), true);
              } finally {
                await read(() => (operation ? api.closeClientConnectionSession(connectionId, database, clientSessionId!, target.catalog, true) : api.closeClientConnectionSession(connectionId, database, clientSessionId!, target.catalog)), true);
              }
            }
          : undefined,
      });

      operation?.check();
      const outputPath = operation?.outputPath ?? (await resolveTableExportOutputPath(target, "json", outputDirectory));
      if (!outputPath) return false;
      if (task && operation) {
        task.canCancel = false;
        operation.setActive(task, undefined);
      }
      await read(() => api.exportQueryResultJson(outputPath, result.columns, result.rows));
      if (task) {
        task.status = "Done";
        task.rowsExported = result.rows.length;
        task.totalRows = result.rows.length;
        task.finishedAt = Date.now();
      }
      if (!suppressDoneToast && !task?.removed) {
        notifyExportComplete({
          filePath: outputPath,
          message: t("grid.exported"),
          openFolderLabel: t("exportProgress.openFolder"),
          toast,
        });
      }
      return true;
    } catch (error: any) {
      if (operation) {
        if (task) {
          task.status = error instanceof SnapshotCompletionError && error.status === "unknown" ? "Unknown" : error instanceof SnapshotCompletionError && error.status === "cancelled" ? "Cancelled" : "Error";
          task.errorMessage = error?.message || String(error);
          task.finishedAt = task.status === "Unknown" ? undefined : Date.now();
        }
        throw error;
      }
      toast(t("grid.exportFailed", { message: translateBackendError(t, error) }), 5000);
      return false;
    }
  }

  function showSidebarTreeXlsxHeaderDialog(hasComments: boolean, defaultBatchSize: number | undefined, tableCount: number): Promise<XlsxExportOptions | null> {
    if (typeof document === "undefined") return Promise.resolve({ headerMode: "name", autoFilter: false });

    return new Promise((resolve) => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const app = createApp(XlsxHeaderDialog, {
        open: true,
        showHeaderOptions: hasComments,
        showExecutionMode: isTauriRuntime(),
        defaultBatchSize,
        tableCount,
        initialExecutionMode: getDefaultExportExecutionMode(),
        onConfirm: (exportOptions: XlsxExportOptions) => {
          resolve(exportOptions);
          app.unmount();
          document.body.removeChild(container);
        },
        onCancel: () => {
          resolve(null);
          app.unmount();
          document.body.removeChild(container);
        },
      });
      app.use(i18n);
      app.mount(container);
    });
  }

  function tableExportTargetFromNode(node: TableExportSource): SidebarTableExportTarget | null {
    const connectionId = node.connectionId;
    const database = node.database;
    const config = connectionStore.getConfig(connectionId);
    if (!config) return null;
    const editorSettings = settingsStore.editorSettings;
    const databaseType = effectiveDatabaseTypeForConnection(config);

    return {
      nodeId: node.id,
      connectionId,
      database,
      schema: node.schema || undefined,
      metadataSchema: node.schema || database,
      catalog: node.catalog,
      tableName: node.label,
      tableType: node.tableType,
      skipCount: skipMySqlViewExportCount(databaseType, node.type === "view" ? "VIEW" : node.tableType),
      databaseType,
      loadColumnMetadata: config.db_type === "neo4j",
      identifierQuote: connectionStore.connectionIdentifierQuote(connectionId),
      batchSize: editorSettings.exportBatchSize,
      rowLimit: editorSettings.exportRowLimitEnabled ? editorSettings.exportRowLimit : null,
      csvWithoutBom: editorSettings.csvWithoutBom,
      csvQuoteMode: csvExportMode(editorSettings),
      nullLiteral: csvNullLiteralForMode(editorSettings.csvNullMode),
      primaryKeyMode: editorSettings.dataGridExtractorOptions.sql.primaryKeyMode,
      omitDatabaseQualifier: dropsSchemaQualifier(effectiveDatabaseTypeForConnection(config), editorSettings.generateSqlIncludeDatabaseName, node.catalog),
      dateTimeFormat: editorSettings.globalDateTimeExportFormat || undefined,
      connectionFingerprint: connectionConfigFingerprint(config),
      connectionType: config.db_type,
      queryTimeoutSecs: config.query_timeout_secs,
    };
  }

  function currentTableExportTargets(): SidebarTableExportTarget[] {
    const targets = tableDataExportTargets()
      .map((node) => tableExportTargetFromNode(node))
      .filter((target): target is SidebarTableExportTarget => target != null);
    applyTableExportFileBaseNames(targets);
    return targets;
  }

  async function exportTableData(target: SidebarTableExportTarget, format: "csv" | "xlsx" | "sql", exportOptions: ExportTableDataOptions = {}) {
    const { columnInfos, headerMode = "name", autoFilter = true, bigintAsText, outputDirectory, suppressDoneToast = false, insertDialect = "source", insertMode, operation } = exportOptions;
    const { connectionId, database } = target;

    let task: ExportTask | null = operation?.task ?? null;
    try {
      const outputPath = operation?.outputPath ?? (await resolveTableExportOutputPath(target, format, outputDirectory));
      if (!outputPath) return false;

      operation?.check();
      await connectionStore.ensureConnected(connectionId);
      operation?.check();
      task = operation?.task ?? addExportTask(target.tableName, format, outputPath);
      const currentTask = task;
      const read = operation?.read ?? (<T>(request: () => Promise<T>) => request());
      operation?.setActive(currentTask, undefined);
      const exportColumnInfos = columnInfos ?? (target.loadColumnMetadata ? await read(() => api.getColumns(connectionId, database, target.metadataSchema, target.tableName, target.catalog)) : undefined);
      const queryColumns = exportColumnInfos?.map((column) => column.name);
      const primaryKeys = exportColumnInfos?.filter((column) => column.is_primary_key).map((column) => column.name);
      if (target.databaseType === "victoriametrics") {
        const result = await fetchTableDataForExport({
          databaseType: target.databaseType,
          schema: target.schema,
          tableName: target.tableName,
          tableType: target.tableType,
          pageSize: target.batchSize,
          rowLimit: target.rowLimit,
          executePage: (sql) => read(() => api.executeQuery(connectionId, database, sql)),
        });
        operation?.check();
        if (operation && (result.execution_error || result.large_value_cells?.length || result.truncated)) throw new SnapshotCompletionError(result.execution_error && result.error?.operationOutcome !== "not_started" ? "unknown" : "failed", "Incomplete table export result");
        if (operation) currentTask.canCancel = false;
        operation?.setActive(currentTask, undefined);
        if (format === "csv") {
          await read(() => api.exportQueryResultCsv(outputPath, result.columns, result.rows, target.csvQuoteMode, target.nullLiteral, target.csvWithoutBom));
        } else {
          const comments = result.columns.map((name) => exportColumnInfos?.find((column) => column.name.toLocaleLowerCase() === name.toLocaleLowerCase())?.comment);
          const headerOverrides = buildXlsxHeaderOverrides(result.columns, comments, headerMode);
          await read(() =>
            api.exportQueryResultXlsx(outputPath, target.tableName, result.columns, result.column_types ?? result.columns.map(() => ""), headerOverrides, result.rows, undefined, autoFilter, target.dateTimeFormat, xlsxHeaderUsesCommentRows(headerMode), ...xlsxBigintAsTextArgument(bigintAsText)),
          );
        }
        currentTask.status = "Done";
        currentTask.rowsExported = result.rows.length;
        currentTask.totalRows = result.rows.length;
        if (!suppressDoneToast && !currentTask.removed) {
          notifyExportComplete({
            filePath: outputPath,
            message: t("grid.exported"),
            openFolderLabel: t("exportProgress.openFolder"),
            toast,
          });
        }
        return true;
      }
      const columnComments =
        format === "xlsx" && exportColumnInfos
          ? buildXlsxHeaderOverrides(
              exportColumnInfos.map((column) => column.name),
              exportColumnInfos.map((column) => column.comment),
              headerMode,
            )
          : undefined;
      const request: api.TableExportRequest = {
        exportId: currentTask.exportId,
        connectionId,
        database,
        schema: target.schema,
        identifierQuote: target.identifierQuote,
        tableName: target.tableName,
        filePath: outputPath,
        format,
        ...(format === "sql"
          ? {
              insertMode,
              insertDialect,
              omitDatabaseQualifier: target.omitDatabaseQualifier,
            }
          : {}),
        csvWithoutBom: target.csvWithoutBom,
        csvQuoteMode: target.csvQuoteMode,
        nullLiteral: target.nullLiteral,
        columns: queryColumns,
        columnTypes: format === "xlsx" && target.databaseType === "postgres" ? exportColumnInfos?.map((column) => (column.data_type.trim().toLowerCase() === "bytea" ? column.data_type : undefined)) : undefined,
        columnComments,
        ...(format === "xlsx" && bigintAsText && exportColumnInfos && { columnTypes: exportColumnInfos.map((column) => column.data_type) }),
        headerCommentRows: format === "xlsx" ? xlsxHeaderUsesCommentRows(headerMode) : undefined,
        ...(format === "xlsx" && bigintAsText && { bigintAsText }),
        autoFilter: format === "xlsx" ? autoFilter : undefined,
        primaryKeys,
        primaryKeyMode: target.primaryKeyMode,
        batchSize: target.batchSize,
        skipCount: format === "sql" || target.skipCount,
        rowLimit: target.rowLimit,
      };

      operation?.check();
      let terminalSeen = false;
      let terminalProgress: api.TableExportProgress | undefined;
      operation?.setActive(currentTask, () => api.cancelTableExport(currentTask.exportId));
      const onProgress = (progress: api.TableExportProgress) => {
        terminalSeen ||= progress.status === "Done" || progress.status === "Error" || progress.status === "Cancelled";
        if (progress.status === "Done" || progress.status === "Error" || progress.status === "Cancelled") terminalProgress = progress;
        updateTableExportTask(currentTask.exportId, progress);
        if (progress.status === "Done") {
          if (!suppressDoneToast && !currentTask.removed) {
            notifyExportComplete({
              filePath: request.filePath,
              message: t("grid.exported"),
              openFolderLabel: t("exportProgress.openFolder"),
              toast,
            });
          }
        } else if (progress.status === "Error" && !currentTask.removed) toast(t("grid.exportFailed", { message: translateBackendError(t, progress.errorMessage || "") }), 5000);
      };
      await (operation ? api.startTableExport(request, onProgress, true) : api.startTableExport(request, onProgress)).catch((error) => {
        if (error instanceof SnapshotCompletionError && error.status === "failed") throw error;
        if (operation && !terminalSeen) throw new SnapshotCompletionError("unknown", error instanceof Error ? error.message : String(error));
        if (operation && terminalProgress?.status === "Done") return terminalProgress;
        if (operation && terminalProgress?.status === "Cancelled") throw new SnapshotCompletionError("cancelled", terminalProgress.errorMessage || "Export cancelled");
        throw error;
      });
      if (operation && !terminalSeen) throw new SnapshotCompletionError("unknown", "Export completion was not confirmed");
      if (operation && terminalProgress) updateTableExportTask(currentTask.exportId, terminalProgress);
      return true;
    } catch (error: any) {
      if (operation) {
        if (task) {
          task.status = error instanceof SnapshotCompletionError && error.status === "unknown" ? "Unknown" : error instanceof SnapshotCompletionError && error.status === "cancelled" ? "Cancelled" : "Error";
          task.errorMessage = error?.message || String(error);
          task.finishedAt = task.status === "Unknown" ? undefined : Date.now();
        }
        throw error;
      }
      if (task) {
        task.status = "Error";
        task.errorMessage = error?.message || String(error);
      }
      toast(t("grid.exportFailed", { message: translateBackendError(t, error) }), 5000);
      return false;
    }
  }

  async function resolveMultiTableExportDirectory(targetCount: number): Promise<string | undefined | null> {
    if (targetCount <= 1) return undefined;
    if (!isTauriRuntime()) return "";
    return pickTableExportDirectory();
  }

  function verifyTableExportSelection(targets: readonly SidebarTableExportTarget[]): boolean {
    const currentTargets = currentTableExportTargets();
    if (currentTargets.length === targets.length && targets.every((target, index) => tableExportSelectionKey(target) === tableExportSelectionKey(currentTargets[index]!))) return true;
    toast(t("exportProgress.connectionChanged"), 5000);
    return false;
  }

  async function submitTableExports(targets: SidebarTableExportTarget[], format: "csv" | "xlsx" | "sql" | "json", outputDirectory: string | undefined, mode: ManualExportMode, optionsForTarget: (target: SidebarTableExportTarget) => ExportTableDataOptions, concurrency = 1) {
    const capturedOptions = targets.map((target) => {
      const options = optionsForTarget(target);
      return { ...options, columnInfos: options.columnInfos?.map((column) => ({ ...column })) };
    });
    const paths: string[] = [];
    for (const target of targets) {
      const path = await resolveTableExportOutputPath(target, format, outputDirectory);
      if (!path) return;
      paths.push(path);
    }
    if (!verifyTableExportSelection(targets)) return;

    const task = addExportTask(targets.map((target) => target.tableName).join(", "), format, targets.length === 1 ? paths[0]! : outputDirectory!);
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    tracker.submitExportTask(
      task,
      mode,
      async () => {
        const controller = new AbortController();
        const active = new Map<ExportTask, () => Promise<void>>();
        const unresolved = new Set<ExportTask>();
        let unknownMessage: string | undefined;
        let nextIndex = 0;
        let exported = 0;

        function canCancelChild(child: ExportTask) {
          return child.canCancel !== false && (child.status === "Running" || child.status === "PreparingSnapshot" || child.status === "Writing");
        }

        function updateCancelAvailability() {
          const canStopWaiting = unknownMessage === undefined && nextIndex < targets.length;
          task.canCancel = !controller.signal.aborted && (canStopWaiting || [...active.keys()].some(canCancelChild));
        }

        function markUnknown(child: ExportTask, message: string) {
          unknownMessage ??= message;
          unresolved.add(child);
          child.canRemove = false;
          // Acknowledging one unknown child cannot release its still-running siblings.
          task.canRemove = false;
        }

        async function cancelBatch() {
          if (controller.signal.aborted) return;
          controller.abort();
          task.status = "Cancelling";
          await Promise.allSettled([...active.values()].map((cancel) => cancel()));
        }
        tracker.registerTaskCancelHandler(task.exportId, cancelBatch);

        async function exportTarget(index: number) {
          const target = targets[index]!;
          const child = targets.length === 1 ? task : addExportTask(target.tableName, format, paths[index]!);
          let uncertainMessage: string | undefined;
          let cancelRequest: (() => Promise<void>) | undefined;

          const cancelChild = async () => {
            if (child === task ? child.canCancel === false : !canCancelChild(child)) return;
            child.status = "Cancelling";
            updateCancelAvailability();
            await cancelRequest?.();
          };
          active.set(child, cancelChild);
          if (child !== task) tracker.registerTaskCancelHandler(child.exportId, cancelBatch, task.exportId);
          updateCancelAvailability();

          function check() {
            if (uncertainMessage !== undefined) throw new SnapshotCompletionError("unknown", uncertainMessage);
            if (controller.signal.aborted) throw new SnapshotCompletionError("cancelled", "Export cancelled");
            const config = connectionStore.getConfig(target.connectionId);
            if (!config || connectionConfigFingerprint(config) !== target.connectionFingerprint) throw new SnapshotCompletionError("failed", t("exportProgress.connectionChanged"));
          }

          async function read<T>(request: () => Promise<T>, cleanup = false): Promise<T> {
            if (!cleanup) check();
            let result: T;
            try {
              result = await request();
            } catch (error) {
              if (error instanceof SnapshotCompletionError && error.status !== "unknown") throw error;
              uncertainMessage ??= error instanceof Error ? error.message : String(error);
              markUnknown(child, uncertainMessage);
              throw new SnapshotCompletionError("unknown", uncertainMessage);
            }
            if (!cleanup && child.canCancel !== false) check();
            return result;
          }

          try {
            const operation: NonNullable<ExportTableDataOptions["operation"]> = {
              outputPath: paths[index]!,
              task: child,
              check,
              read,
              setActive: (_current, cancel) => {
                cancelRequest = cancel;
                updateCancelAvailability();
              },
            };
            const succeeded = format === "json" ? await exportDataLegacyForTarget(target, outputDirectory, targets.length > 1, operation) : await exportTableData(target, format, { ...capturedOptions[index], suppressDoneToast: targets.length > 1, operation });
            if (succeeded && child.status === "Done") exported++;
            if (child.status === "Error") {
              task.errorMessage ??= child.errorMessage;
            }
            if (child.status === "Cancelled") void cancelBatch();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof SnapshotCompletionError && error.status === "unknown") {
              markUnknown(child, message);
            } else if (error instanceof SnapshotCompletionError && error.status === "cancelled") {
              void cancelBatch();
            } else {
              task.errorMessage ??= message;
              if (!task.removed) toast(t("grid.exportFailed", { message: translateBackendError(t, error) }), 5000);
            }
          } finally {
            active.delete(child);
            if (!unresolved.has(child)) {
              if (child !== task) tracker.unregisterTaskCancelHandler(child.exportId);
              child.canRemove = true;
            }
            updateCancelAvailability();
          }
        }

        async function worker() {
          while (nextIndex < targets.length && unknownMessage === undefined && !controller.signal.aborted && !task.removed) {
            await exportTarget(nextIndex++);
          }
        }

        try {
          const workers = normalizeTableExportConcurrency(concurrency, targets.length);
          const results = await Promise.allSettled(Array.from({ length: workers }, worker));
          const unexpectedFailure = results.find((result) => result.status === "rejected");
          if (unexpectedFailure) markUnknown(task, String(unexpectedFailure.reason));
          if (unknownMessage !== undefined) {
            task.status = "Unknown";
            task.errorMessage = unknownMessage;
            task.finishedAt = undefined;
            return "unknown";
          }
          task.status = exported === targets.length ? "Done" : controller.signal.aborted ? "Cancelled" : "Error";
          task.finishedAt = Date.now();
          if (!task.removed && targets.length > 1 && exported > 0) toast(t("contextMenu.exportDataMultipleSuccess", { count: exported }));
          return "settled";
        } finally {
          task.canCancel = false;
          task.canRemove = true;
          if (unknownMessage === undefined) tracker.unregisterTaskCancelHandler(task.exportId);
          for (const child of unresolved) {
            child.canCancel = false;
            child.canRemove = true;
          }
        }
      },
      (current) => {
        if (current.status === "Done" || current.status === "Error" || current.status === "Cancelled" || current.status === "Unknown") complete();
      },
    );
    if (mode === "immediate") await completion;
  }

  async function exportQueuedMongoCollection({ connectionId, database, collection }: MongoExportSource, outputFormat: MongoCollectionExportFormat, outputPath: string, mode: ManualExportMode, fingerprint: string | undefined) {
    const format = outputFormat === "bsonGzip" ? "bson" : outputFormat;
    const task = addExportTask(collection, format, outputPath);
    task.canCancel = true;
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    tracker.submitExportTask(
      task,
      mode,
      async () => {
        let started = false;
        let cancelled = false;
        tracker.registerTaskCancelHandler(task.exportId, async () => {
          cancelled = true;
          task.status = "Cancelling";
          if (started) await api.cancelMongodbExport(task.exportId);
        });
        const check = () => {
          const current = connectionStore.getConfig(connectionId);
          if (!current || connectionConfigFingerprint(current) !== fingerprint) throw new Error(t("exportProgress.connectionChanged"));
        };
        try {
          check();
          await connectionStore.ensureConnected(connectionId);
          check();
          if (cancelled) {
            task.status = "Cancelled";
            task.finishedAt = Date.now();
            return "settled";
          }
          started = true;
          const summary = await api.exportMongodbQuery(
            { exportId: task.exportId, connectionId, database, collection, format, includeHeader: true, gzip: outputFormat === "bsonGzip", filePath: outputPath },
            (progress) => {
              task.rowsExported = progress.documentsRead;
              task.totalRows = progress.totalDocuments ?? null;
              if (task.status !== "Cancelling") task.status = "Writing";
              task.errorMessage = progress.errorMessage ?? null;
            },
            true,
          );
          task.status = "Done";
          task.rowsExported = summary.documentsExported;
          task.finishedAt = Date.now();
          if (!task.removed) notifyExportComplete({ filePath: outputPath, message: t("grid.exported"), openFolderLabel: t("exportProgress.openFolder"), toast });
          return "settled";
        } catch (error) {
          task.errorMessage = error instanceof Error ? error.message : String(error);
          const status = error instanceof SnapshotCompletionError ? error.status : started ? "unknown" : "failed";
          task.status = status === "unknown" ? "Unknown" : status === "cancelled" ? "Cancelled" : "Error";
          task.finishedAt = status === "unknown" ? undefined : Date.now();
          if (!task.removed && status !== "cancelled") toast(t("grid.exportFailed", { message: translateBackendError(t, error) }), 5000);
          return status === "unknown" ? "unknown" : "settled";
        } finally {
          if (task.status !== "Unknown") tracker.unregisterTaskCancelHandler(task.exportId);
          task.canCancel = false;
        }
      },
      (current) => {
        if (current.status === "Done" || current.status === "Error" || current.status === "Cancelled" || current.status === "Unknown") complete();
      },
    );
    if (mode === "immediate") await completion;
  }

  async function exportWebMongoCollection({ connectionId, database, collection }: MongoExportSource, outputFormat: MongoCollectionExportFormat, outputPath: string) {
    const format: api.MongoExportFormat = outputFormat === "bsonGzip" ? "bson" : outputFormat;
    let task: ExportTask | null = null;
    try {
      await connectionStore.ensureConnected(connectionId);
      task = addExportTask(collection, format, outputPath);
      const currentTask = task;
      await api.exportMongodbQuery(
        {
          exportId: currentTask.exportId,
          connectionId,
          database,
          collection,
          format,
          includeHeader: true,
          gzip: outputFormat === "bsonGzip",
          filePath: outputPath,
        },
        (progress) => {
          currentTask.rowsExported = progress.documentsRead;
          currentTask.totalRows = progress.totalDocuments ?? null;
          if (progress.status === "running") currentTask.status = "Writing";
          else if (progress.status === "done") {
            currentTask.status = "Done";
            currentTask.finishedAt = Date.now();
          } else if (progress.status === "error") {
            currentTask.status = "Error";
            currentTask.errorMessage = progress.errorMessage ?? null;
          } else if (progress.status === "cancelled") currentTask.status = "Cancelled";
        },
      );
      notifyExportComplete({
        filePath: outputPath,
        message: t("grid.exported"),
        openFolderLabel: t("exportProgress.openFolder"),
        toast,
      });
    } catch (error: unknown) {
      if (task) {
        task.status = "Error";
        task.errorMessage = error instanceof Error ? error.message : String(error);
      }
      toast(t("grid.exportFailed", { message: translateBackendError(t, error) }), 5000);
    }
  }

  async function exportMongoCollection(outputFormat: MongoCollectionExportFormat) {
    if (!("activeNode" in options)) return;
    const selection = options.acceptedSelectionIds() ?? connectionStore.selectedTreeNodeIds;
    const targets = sidebarMongoCollectionExportTargets(options.activeNode.value, connectionStore.treeNodes, selection).map(({ connectionId, database, label }) => ({ connectionId, database, collection: label }));
    if (targets.length === 0) return;

    const mode = isTauriRuntime() ? getDefaultExportExecutionMode() : undefined;
    const config = mode ? connectionStore.getConfig(targets[0]!.connectionId) : undefined;
    const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const directory = await resolveMultiTableExportDirectory(targets.length);
    if (directory === null) return;

    const extension = outputFormat === "bsonGzip" ? "bson.gz" : outputFormat;
    const usedNames = new Set<string>();
    for (const target of targets) {
      let name = target.collection;
      if (targets.length > 1) {
        const base = sanitizeExportBaseName(name) || "collection";
        name = base;
        let suffix = 2;
        while (usedNames.has(name.normalize().toLowerCase())) name = `${base}-${suffix++}`;
        usedNames.add(name.normalize().toLowerCase());
      }
      const path = await resolveExportOutputPath(name, extension, directory);
      if (!path) return;
      if (mode) await exportQueuedMongoCollection(target, outputFormat, path, mode, fingerprint);
      else await exportWebMongoCollection(target, outputFormat, path);
    }
  }

  async function exportData(format: "csv" | "json" | "sql", insertDialect: SqlInsertDialect = "source", advanced = false) {
    const targets = currentTableExportTargets();
    if (!targets.length) return;
    if (format === "sql" && targets.some((target) => mysqlDataCharsetEnabled(connectionStore.getConfig(target.connectionId)))) {
      toast(t("connection.mysqlDataCharsetExportHint"), 5000);
      return;
    }

    const isDesktop = isTauriRuntime();
    const firstBatchableTarget = targets.find((target) => supportsExportReadBatches(target.databaseType));
    const defaultBatchSize = firstBatchableTarget ? (format === "json" ? TABLE_DATA_EXPORT_PAGE_SIZE : firstBatchableTarget.batchSize) : undefined;
    const showOptions = format === "sql" || ((targets.length > 1 || advanced) && (defaultBatchSize !== undefined || isDesktop));
    const options = showOptions ? await showSqlInsertModeDialog({ format, defaultBatchSize, tableCount: isDesktop ? targets.length : undefined, showExecutionMode: isDesktop, ...(advanced ? { advancedOpen: true } : {}) }) : undefined;
    if (options === null) return;
    const configuredTargets = targets.map((target) => ({
      ...target,
      batchSize: supportsExportReadBatches(target.databaseType) ? (options?.batchSize ?? defaultBatchSize ?? target.batchSize) : TABLE_DATA_EXPORT_PAGE_SIZE,
    }));
    const mode = isDesktop ? (options?.executionMode ?? getDefaultExportExecutionMode()) : undefined;

    const outputDirectory = await resolveMultiTableExportDirectory(targets.length);
    if (outputDirectory === null) return;

    if (mode) return submitTableExports(configuredTargets, format, outputDirectory, mode, () => ({ insertDialect, insertMode: options?.insertMode }), options?.concurrency);

    if (format === "json") {
      let exported = 0;
      for (const target of configuredTargets) {
        if (await exportDataLegacyForTarget(target, outputDirectory, targets.length > 1)) exported += 1;
      }
      if (targets.length > 1 && exported > 0) toast(t("contextMenu.exportDataMultipleSuccess", { count: exported }));
      return;
    }

    let exported = 0;
    for (const target of configuredTargets) {
      if (await exportTableData(target, format, { outputDirectory, suppressDoneToast: targets.length > 1, insertDialect, insertMode: options?.insertMode })) exported += 1;
    }
    if (targets.length > 1 && exported > 0) toast(t("contextMenu.exportDataMultipleSuccess", { count: exported }));
  }

  async function exportDataXlsx() {
    const targets = currentTableExportTargets();
    if (!targets.length) return;

    const columnInfosByTarget = new Map<string, ColumnInfo[] | undefined>();
    let hasComments = false;
    for (const target of targets) {
      let columnInfos: ColumnInfo[] | undefined;
      try {
        await connectionStore.ensureConnected(target.connectionId);
        columnInfos = await api.getColumns(target.connectionId, target.database, target.metadataSchema, target.tableName, target.catalog);
        if (hasXlsxHeaderComments(columnInfos.map((column) => column.comment))) hasComments = true;
      } catch {
        // Export still works with field-name headers when column metadata is unavailable.
      }
      columnInfosByTarget.set(tableExportTargetCacheKey(target), columnInfos);
    }

    const isDesktop = isTauriRuntime();
    const defaultBatchSize = targets.find((target) => supportsExportReadBatches(target.databaseType))?.batchSize;
    const xlsxOptions = await showSidebarTreeXlsxHeaderDialog(hasComments, defaultBatchSize, isDesktop ? targets.length : 1);
    if (xlsxOptions === null) return;
    const configuredTargets = targets.map((target) => ({
      ...target,
      batchSize: supportsExportReadBatches(target.databaseType) ? (xlsxOptions.batchSize ?? target.batchSize) : TABLE_DATA_EXPORT_PAGE_SIZE,
    }));
    const mode = isDesktop ? (xlsxOptions.executionMode ?? getDefaultExportExecutionMode()) : undefined;

    const outputDirectory = await resolveMultiTableExportDirectory(targets.length);
    if (outputDirectory === null) return;

    if (mode)
      return submitTableExports(
        configuredTargets,
        "xlsx",
        outputDirectory,
        mode,
        (target) => ({ columnInfos: columnInfosByTarget.get(tableExportTargetCacheKey(target)), headerMode: xlsxOptions.headerMode, autoFilter: xlsxOptions.autoFilter, bigintAsText: xlsxOptions.bigintAsText }),
        xlsxOptions.concurrency,
      );

    let exported = 0;
    for (const target of configuredTargets) {
      if (
        await exportTableData(target, "xlsx", {
          columnInfos: columnInfosByTarget.get(tableExportTargetCacheKey(target)),
          headerMode: xlsxOptions.headerMode,
          autoFilter: xlsxOptions.autoFilter,
          bigintAsText: xlsxOptions.bigintAsText,
          outputDirectory,
          suppressDoneToast: targets.length > 1,
        })
      ) {
        exported += 1;
      }
    }
    if (targets.length > 1 && exported > 0) toast(t("contextMenu.exportDataMultipleSuccess", { count: exported }));
  }

  return {
    copyStructureAs,
    copyStructureDocText,
    copyStructurePreview,
    exportData,
    exportDataXlsx,
    exportMongoCollection,
    exportMongoStructure,
    exportStructure,
    saveStructurePreview,
    selectTextareaContent,
  };
}
