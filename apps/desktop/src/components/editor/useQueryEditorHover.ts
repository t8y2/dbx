import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { formatSqlForDisplay, sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { ddlTextPreferencesFrom } from "@/lib/sql/ddlTextPreferences";
import { applyDdlDatabaseQualifier, applyTableDdlPreviewPreferences, ddlQuoteFoldingDialectFor, omitDdlIdentifierQuotes } from "@/lib/sql/ddlDisplay";
import { sqlCompletionContextFromSemantic } from "@/lib/sql/semantic/completion";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import { mysqlRoutineVariableDeclaration } from "@/lib/sql/mysqlRoutineVariables";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import { findCteColumnResolution, resolveCteColumnOrigins, type CteColumnOrigin } from "@/lib/sql/semantic/cteNavigation";
import type { SqlSemanticModel, SqlSemanticRowSource } from "@/lib/sql/semantic/types";
import { resolveSqlSemanticNavigationTarget } from "@/lib/sql/semantic/references";
import { extractQualifiedIdentifierAt, isSqlKeyword, splitQualifiedIdentifier, sqlObjectHoverDetail, sqlObjectNavigationSourceKind } from "@/lib/sql/sqlNavigation";
import type { QueryContextObjectTarget } from "@/lib/sql/queryCursorTableTarget";
import { buildHoverTableSql, ddlForHoverPreview, hoverTableMatchesScope, quoteIdentifier, quoteQualifiedName, reformatHoverDdl, scopeHoverTables, type HoverTableScope } from "@/lib/editor/hoverTableSql";
import { matchHoverTableCandidates, resolveHoverTableLookupTarget } from "@/lib/editor/hoverTableLookup";
import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";
import { resolveMetadataColumnName } from "@/lib/sql/sqlAnalysis";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import * as api from "@/lib/backend/api";
import { tableCompletionComment, type SqlCompletionColumn } from "@/lib/sql/sqlCompletion";
import type { ColumnInfo, IndexInfo } from "@/types/database";
import type { Ref } from "vue";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { useQueryEditorCompletionMetadata } from "./useQueryEditorCompletionMetadata";
import type { createQueryEditorHoverContent } from "./queryEditorHoverContent";

interface QueryEditorHoverOptions {
  props: Readonly<QueryEditorProps>;
  contextMenuOpen: Readonly<Ref<boolean>>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  metadata: ReturnType<typeof useQueryEditorCompletionMetadata>;
  createHoverDom: ReturnType<typeof createQueryEditorHoverContent>["createHoverDom"];
  createTableHoverDom: ReturnType<typeof createQueryEditorHoverContent>["createTableHoverDom"];
  pinTablePreview?: (target: QueryContextObjectTarget, preview: { ddl?: string; columns?: ColumnInfo[]; catalog?: string }) => void;
  semanticCompletionEnabled: boolean;
  maxCompletionTables: number;
}

export function useQueryEditorHover(options: QueryEditorHoverOptions) {
  const { props, contextMenuOpen, settingsStore, connectionStore, metadata: completionMetadata, createHoverDom, createTableHoverDom } = options;
  const { ensureColumnsForTable, getEditorSemanticModel, completionMetadataTarget, mergeCompletionTables, usesLocalOnlyCompletionMetadata, getEditorSqlCompletionContext } = completionMetadata;
  const SEMANTIC_SQL_COMPLETION_ENABLED = options.semanticCompletionEnabled;
  const MAX_COMPLETION_TABLES = options.maxCompletionTables;
  function identifierRangeAt(sql: string, pos: number): { from: number; to: number; text: string; quoted: boolean } | null {
    const dialectId = resolveSqlDialectId({ databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect });
    const located = extractQualifiedIdentifierAt(sql, pos, dialectId);
    if (!located) return null;
    const text = located.parts.map((part) => quoteIdentifier(part.value)).join(".");
    if (!text) return null;
    return { from: located.start, to: located.end, text, quoted: located.parts[located.parts.length - 1].quoted };
  }

  function referencedTableLikeFromSemanticSource(source: SqlSemanticRowSource) {
    const identifierParts = source.qualifiedName?.parts ?? [];
    return {
      name: source.name,
      nameQuoted: !!identifierParts[identifierParts.length - 1]?.quote,
      database: source.metadataTarget?.database,
      schema: source.qualifierParts[source.qualifierParts.length - 1],
      schemaQuoted: source.qualifierParts.length > 0 ? !!identifierParts[identifierParts.length - 2]?.quote : undefined,
    };
  }

  async function resolveCteColumnHoverColumn(semanticModel: SqlSemanticModel, columnName: string, qualifier?: string): Promise<SqlCompletionColumn | null> {
    try {
      const hit = findCteColumnResolution(semanticModel, columnName, qualifier);
      if (!hit) return null;
      const origins: CteColumnOrigin[] = resolveCteColumnOrigins(semanticModel, hit, columnName);
      if (origins.length === 0) return null;
      // Fetch all candidate origins concurrently (same pattern as expandSelectStar);
      // origin order still decides which match wins.
      const matched = await Promise.all(
        origins.map(async (origin) => {
          const reference = referencedTableLikeFromSemanticSource(origin.source);
          const columns = await ensureColumnsForTable(reference, reference);
          return columns?.find((candidate) => candidate.name.toLowerCase() === origin.column.toLowerCase()) ?? null;
        }),
      );
      return matched.find((column) => column != null) ?? null;
    } catch {
      return null;
    }
  }

  async function resolveSqlHoverTooltip(currentView: EditorViewType, pos: number) {
    const generation = completionMetadata.generation;
    if (!props.connectionId || props.database == null || contextMenuOpen.value) return null;

    const sql = sqlDocumentText(currentView.state.doc);
    const range = identifierRangeAt(sql, pos);
    if (!range) return null;
    const columnTooltip = (column: SqlCompletionColumn) => ({
      pos: range.from,
      end: range.to,
      create: () => createHoverDom(column.name, column.dataType || "column", undefined, [column.schema ? `${column.schema}.${column.table}` : column.table, ...(column.comment?.trim() ? [column.comment.trim()] : [])]),
    });

    const identifier = range.text;
    const parts = splitQualifiedIdentifier(identifier);
    const name = parts[parts.length - 1] ?? identifier;
    const qualifier = parts.length > 1 ? parts[parts.length - 2] : undefined;
    if (props.databaseType === "mysql" && parts.length === 1) {
      const declaration = mysqlRoutineVariableDeclaration(sql, range.to, name);
      if (declaration) return { pos: range.from, end: range.to, create: () => createHoverDom(name, declaration) };
    }
    if (parts.length === 1 && !range.quoted && isSqlKeyword(name)) return null;
    let semanticModel: ReturnType<typeof buildSqlSemanticModel> | null = null;
    if (SEMANTIC_SQL_COMPLETION_ENABLED) {
      try {
        semanticModel = getEditorSemanticModel(sql, pos, currentView.state);
      } catch (error) {
        semanticModel = null;
        console.warn(`[DBX] Failed to build semantic model for hover tooltip:`, error);
      }
    }
    const semanticTarget = semanticModel ? resolveSqlSemanticNavigationTarget(semanticModel, parts) : null;
    const semanticQualifierIsRowSource = !!qualifier && !!semanticTarget && (semanticTarget.alias?.toLowerCase() === qualifier.toLowerCase() || semanticTarget.source.name.toLowerCase() === qualifier.toLowerCase());
    const tableLookupName = semanticTarget && !semanticQualifierIsRowSource ? semanticTarget.name : name;
    const qualifiedTableLookup = semanticTarget?.schema ? `${semanticTarget.schema}.${semanticTarget.name}` : identifier;

    // CTE-derived columns: trace to the physical column and show its type/source/comment before
    // the generic table/column fallback (which cannot see inside a CTE body).
    if (semanticModel) {
      const cteColumn = await resolveCteColumnHoverColumn(semanticModel, name, qualifier);
      if (cteColumn) return columnTooltip(cteColumn);
    }

    const lookup = resolveHoverTableLookupTarget({
      database: props.database,
      schema: props.schema,
      catalog: props.catalog,
      databaseType: props.databaseType,
      tableName: tableLookupName,
      // Alias.column must not be treated as schema.table; keep the bare column/table token.
      identifierParts: semanticQualifierIsRowSource ? [tableLookupName] : parts,
      semanticDatabase: semanticQualifierIsRowSource ? undefined : semanticTarget?.database,
      semanticSchema: semanticQualifierIsRowSource ? undefined : semanticTarget?.schema,
      mode: settingsStore.editorSettings.tableHoverLookupMode,
    });

    const hoverTarget = completionMetadataTarget({
      name: lookup.tableName,
      catalog: lookup.catalogFromQualifier ? (lookup.catalog ?? null) : lookup.catalog,
      // Keep the hovered table's own database so metadata/DDL requests never fall back
      // to the tab's database (cross-database `b.orders` while tab database `a` is selected).
      database: lookup.database,
      schema: lookup.schema,
    });
    if (!hoverTarget) return null;
    const hoverScope: HoverTableScope = {
      catalog: hoverTarget.catalog,
      database: hoverTarget.database,
      schema: hoverTarget.schema,
    };
    // MySQL-family engines address `other_db.table` with the selected database
    // cleared (no schema); the toolbar value must not leak into that lookup.
    const preferredSchema = lookup.schemaFromQualifier ? hoverScope.schema : props.schema;
    const matchHoverTable = (tables: typeof completionMetadata.cachedTables) =>
      matchHoverTableCandidates(tables, {
        lookups: [qualifiedTableLookup, identifier],
        tableName: tableLookupName,
        preferredSchema,
      });

    try {
      const searchLocal = (schema?: string) => {
        const scopeForFilter: HoverTableScope = { ...hoverScope, schema };
        const localTables = connectionStore.lookupLocalCompletionTables(props.connectionId!, hoverScope.database, tableLookupName, MAX_COMPLETION_TABLES, schema, hoverScope.catalog);
        const localHoverTables = schema ? scopeHoverTables(localTables, scopeForFilter) : scopeHoverTables(localTables, { ...hoverScope, schema: undefined });
        return localHoverTables;
      };
      const searchRemote = async (schema: string | undefined, globalSearch: boolean) => {
        const loadedTables = await connectionStore.listCompletionTables(props.connectionId!, hoverScope.database, tableLookupName, MAX_COMPLETION_TABLES, schema, globalSearch, preferredSchema, hoverScope.catalog);
        return scopeHoverTables(loadedTables, schema ? { ...hoverScope, schema } : { ...hoverScope, schema: undefined });
      };

      let hoverTables = completionMetadata.cachedTables.filter((table) => (lookup.preferGlobalFirst || !hoverScope.schema ? hoverTableMatchesScope(table, { ...hoverScope, schema: undefined }) : hoverTableMatchesScope(table, hoverScope)));
      let table = matchHoverTable(hoverTables);

      if (!table && !lookup.preferGlobalFirst) {
        const localHoverTables = searchLocal(hoverScope.schema);
        hoverTables = mergeCompletionTables(localHoverTables, hoverTables);
        completionMetadata.cachedTables = mergeCompletionTables(localHoverTables, completionMetadata.cachedTables);
        table = matchHoverTable(hoverTables);
      }

      if (!table && lookup.preferGlobalFirst) {
        const localHoverTables = searchLocal(undefined);
        hoverTables = mergeCompletionTables(localHoverTables, hoverTables);
        completionMetadata.cachedTables = mergeCompletionTables(localHoverTables, completionMetadata.cachedTables);
        table = matchHoverTable(hoverTables);
      }

      if (!table && !usesLocalOnlyCompletionMetadata() && !lookup.preferGlobalFirst) {
        const remoteHoverTables = await searchRemote(hoverScope.schema, false);
        if (generation !== completionMetadata.generation) return null;
        hoverTables = mergeCompletionTables(hoverTables, remoteHoverTables);
        completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, remoteHoverTables);
        table = matchHoverTable(hoverTables);
      }

      if (!table && !usesLocalOnlyCompletionMetadata() && lookup.preferGlobalFirst) {
        const remoteHoverTables = await searchRemote(undefined, true);
        if (generation !== completionMetadata.generation) return null;
        hoverTables = mergeCompletionTables(hoverTables, remoteHoverTables);
        completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, remoteHoverTables);
        table = matchHoverTable(hoverTables);
      }

      if (!table && lookup.allowGlobalFallback && !lookup.preferGlobalFirst) {
        const localHoverTables = searchLocal(undefined);
        hoverTables = mergeCompletionTables(localHoverTables, hoverTables);
        completionMetadata.cachedTables = mergeCompletionTables(localHoverTables, completionMetadata.cachedTables);
        table = matchHoverTable(hoverTables);
        if (!table && !usesLocalOnlyCompletionMetadata()) {
          const remoteHoverTables = await searchRemote(undefined, true);
          if (generation !== completionMetadata.generation) return null;
          hoverTables = mergeCompletionTables(hoverTables, remoteHoverTables);
          completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, remoteHoverTables);
          table = matchHoverTable(hoverTables);
        }
      }

      if (table && settingsStore.editorSettings.showTableDdlHoverPreview && !semanticQualifierIsRowSource && (!qualifier || table.schema?.toLowerCase() === qualifier.toLowerCase() || table.name === name)) {
        // A plain projection has a clear column source in a single-table SELECT, even when
        // a different table with the same name is present in the metadata search results.
        const source = semanticModel?.rowSources.length === 1 ? semanticModel.rowSources[0] : undefined;
        const directProjection = !qualifier && semanticModel?.projections.some((projection) => projection.span.start === range.from && projection.span.end === range.to);
        if (source?.kind === "table" && directProjection) {
          const columns = await ensureColumnsForTable(referencedTableLikeFromSemanticSource(source));
          if (generation !== completionMetadata.generation || contextMenuOpen.value) return null;
          const columnName = resolveMetadataColumnName(
            props.databaseType ?? "",
            name,
            range.quoted,
            columns.map((column) => column.name),
          );
          const column = columns.find((candidate) => candidate.name === columnName);
          if (column) return columnTooltip(column);
        }

        const hoverDatabase = table.database ?? hoverScope.database;
        const hoverSchema = table.schema ?? hoverScope.schema ?? "";
        const hoverQualifiedName = [hoverScope.catalog, hoverDatabase, hoverSchema, table.name].filter(Boolean).join(".");
        const databaseType = props.databaseType;
        const preferences = ddlTextPreferencesFrom(settingsStore.editorSettings);
        const separateIndexes = (databaseType === "oracle" || databaseType === "oceanbase-oracle") && preferences.separateDdlIndexes;
        const objectMetadataRequest = {
          connectionId: props.connectionId,
          queryTimeoutSecs: connectionStore.getConfig(props.connectionId)?.query_timeout_secs,
          database: hoverDatabase,
          schema: hoverSchema,
          tableName: table.name,
          catalog: hoverScope.catalog,
          objectType: sqlObjectNavigationSourceKind(table),
          separateIndexes,
        };
        if (!objectMetadataRequest.objectType && getTableMetadataCapabilities(databaseType).columns) {
          const { connectionId, database, schema, tableName, catalog } = objectMetadataRequest;
          let columns: ColumnInfo[] | undefined;
          try {
            const request = { ...objectMetadataRequest, clientSessionId: props.clientSessionId };
            columns = (await loadObjectMetadataFacet(request, "columns", () => tableReads.getColumns(connectionId, database, schema, tableName, catalog, request.clientSessionId))).value;
          } catch (error) {
            console.warn("[DBX] Failed to load columns for table hover", { database, schema, table: tableName, error });
          }
          if (generation !== completionMetadata.generation || contextMenuOpen.value || props.connectionId !== connectionId || props.databaseType !== databaseType || !settingsStore.editorSettings.showTableDdlHoverPreview) return null;
          if (columns?.length) {
            const tableColumns = columns;
            const tableComment = tableCompletionComment(table);
            const detail = [sqlObjectHoverDetail(table), tableComment].filter(Boolean).join("\n");
            const pin = options.pinTablePreview;
            return {
              pos: range.from,
              end: range.to,
              create: () => createTableHoverDom(table.name, detail, tableColumns, databaseType, pin ? () => pin({ ...table, database, schema, comment: tableComment }, { columns: tableColumns, catalog }) : undefined),
            };
          }
        }

        let sqlContent: string | undefined;
        let tableComment = tableCompletionComment(table);
        const formatDialect = props.formatDialect ?? sqlFormatDialectForDbType(props.databaseType);
        // Kingbase compatibility modes fold identifiers like their mode dialect;
        // quote stripping must follow that folding (#17260), even when the
        // caller passed a formatting dialect derived from the physical type.
        const quoteFoldingDialect = ddlQuoteFoldingDialectFor({
          connection: props.connectionId ? connectionStore.getConfig(props.connectionId) : undefined,
          formatDialect: props.formatDialect,
          databaseType: props.databaseType,
        });
        let metadataLoadFailed = false;

        // The persisted display DDL is canonical across the full-page and hover
        // views. Hover only removes PostgreSQL's appended access-control tail.
        try {
          const { ddl } = await loadObjectDdl(objectMetadataRequest);
          const rawDdl = ddlForHoverPreview(ddl);
          if (rawDdl && rawDdl.trim()) {
            // A view's display DDL wraps the raw (often single-line) view source
            // in `CREATE ... VIEW ... AS`; the table-oriented reformatter cannot
            // lay out a SELECT body, so views reuse the shared display formatter
            // (the same one the sidebar/object-source viewers use). Tables keep
            // the aligned column layout from reformatHoverDdl.
            const isViewObject = objectMetadataRequest.objectType === "VIEW" || objectMetadataRequest.objectType === "MATERIALIZED_VIEW";
            const formatted = isViewObject ? await formatSqlForDisplay(rawDdl, formatDialect, settingsStore.editorSettings.sqlFormatter) : reformatHoverDdl(rawDdl, quoteQualifiedName(hoverQualifiedName));
            const unqualified = applyDdlDatabaseQualifier(formatted, formatDialect, props.databaseType, settingsStore.editorSettings.generateSqlIncludeDatabaseName, hoverDatabase, hoverScope.catalog);
            sqlContent = settingsStore.editorSettings.generateSqlQuoteIdentifiers ? unqualified : omitDdlIdentifierQuotes(unqualified, quoteFoldingDialect);
          }
        } catch (error) {
          if (separateIndexes) metadataLoadFailed = true;
          console.warn(`[DBX] Failed to load table DDL for ${hoverDatabase}.${hoverSchema}.${table.name}:`, error);
        }

        // Fallback path: rebuild the DDL from cached table metadata when the
        // backend DDL is unavailable (empty result or request failure).
        if (!sqlContent && !separateIndexes) {
          let fullColumns: ColumnInfo[] = [];
          let fullIndexes: IndexInfo[] = [];
          try {
            const [columnsResult, indexesResult] = await Promise.all([
              loadObjectMetadataFacet(objectMetadataRequest, "columns", () => tableReads.getColumns(props.connectionId!, hoverDatabase, hoverSchema, table.name, hoverScope.catalog)),
              loadObjectMetadataFacet(objectMetadataRequest, "indexes", () => tableReads.listIndexes(props.connectionId!, hoverDatabase, hoverSchema, table.name, hoverScope.catalog)).catch(() => ({ value: [] as IndexInfo[], cacheStatus: "remote" as const })),
            ]);
            fullColumns = columnsResult.value;
            fullIndexes = indexesResult.value;
          } catch (error) {
            metadataLoadFailed = true;
            console.warn(`[DBX] Failed to load table metadata for ${hoverDatabase}.${hoverSchema}.${table.name}:`, error);
          }
          if (!metadataLoadFailed) {
            try {
              const commentResult = await loadObjectMetadataFacet(objectMetadataRequest, "comment", () => api.getTableComment(props.connectionId!, hoverDatabase, hoverSchema, table.name, hoverScope.catalog));
              tableComment = commentResult.value?.trim() || tableComment;
            } catch (error) {
              console.warn(`[DBX] Failed to load table comment for ${hoverDatabase}.${hoverSchema}.${table.name}:`, error);
            }
          }
          if (fullColumns.length > 0) {
            sqlContent = buildHoverTableSql(quoteQualifiedName(hoverQualifiedName), fullColumns, fullIndexes, tableComment);
            sqlContent = applyDdlDatabaseQualifier(sqlContent, formatDialect, props.databaseType, settingsStore.editorSettings.generateSqlIncludeDatabaseName, hoverDatabase, hoverScope.catalog);
            if (!settingsStore.editorSettings.generateSqlQuoteIdentifiers) sqlContent = omitDdlIdentifierQuotes(sqlContent, quoteFoldingDialect);
            metadataLoadFailed = false;
          }
        }
        if (sqlContent) sqlContent = applyTableDdlPreviewPreferences(sqlContent, databaseType, preferences);
        else if (separateIndexes) metadataLoadFailed = true;
        // Re-check after async metadata load — the context menu may have opened
        // while the DDL request was in flight, and we must not display a hover
        // tooltip on top of an open context menu.
        if (
          contextMenuOpen.value ||
          props.connectionId !== objectMetadataRequest.connectionId ||
          props.databaseType !== databaseType ||
          settingsStore.editorSettings.includeDdlStorage !== preferences.includeDdlStorage ||
          settingsStore.editorSettings.compactDdlSql !== preferences.compactDdlSql ||
          settingsStore.editorSettings.separateDdlIndexes !== preferences.separateDdlIndexes
        )
          return null;
        return {
          pos: range.from,
          end: range.to,
          create: () => {
            const detail = [sqlObjectHoverDetail(table), tableComment].filter(Boolean).join("\n");
            const rows = metadataLoadFailed ? ["[DBX] Failed to load table structure — check connection"] : undefined;
            const ddl = sqlContent;
            const pin = options.pinTablePreview;
            if (!pin || !ddl) return createHoverDom(table.name, detail, ddl, rows);
            return createHoverDom(table.name, detail, ddl, rows, () => pin({ ...table, database: hoverDatabase, schema: hoverSchema, comment: tableComment }, { ddl, catalog: hoverScope.catalog }));
          },
        };
      }

      const legacyContext = getEditorSqlCompletionContext(sql, pos);
      const context = semanticModel ? sqlCompletionContextFromSemantic(semanticModel, legacyContext) : legacyContext;
      const candidates = qualifier ? context.referencedTables.filter((rt) => rt.alias?.toLowerCase() === qualifier.toLowerCase() || rt.name.toLowerCase() === qualifier.toLowerCase()) : context.referencedTables;

      for (const refTable of candidates) {
        const columns: SqlCompletionColumn[] =
          refTable.columns?.map((columnName) => ({
            name: columnName,
            table: refTable.name,
            ...(refTable.schema ? { schema: refTable.schema } : {}),
          })) ?? [];
        if (columns.length === 0) {
          columns.push(...(await ensureColumnsForTable(refTable)));
          if (generation !== completionMetadata.generation) return null;
        }
        const column = columns.find((col) => col.name.toLowerCase() === name.toLowerCase());
        if (column) return columnTooltip(column);
      }
    } catch {
      return null;
    }

    return null;
  }

  return { resolveSqlHoverTooltip };
}
