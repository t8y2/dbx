// The entry of web-tables.js: what the web client's menus of tables write, made by its own
// code. tables.rs runs it and answers what it asks of the database.
import { effectiveDatabaseTypeForConnection, quoteFoldingDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { buildCopyTableDataSql, buildDuplicateTableStructurePlan } from "@/lib/database/dbAdminSql";
import { displayColumnDataType } from "@/lib/database/postgresTypeDisplay";
import { joinExportedDdls } from "@/lib/export/ddlExport";
import { buildSidebarDdlTemplateSql, formatSidebarDdlTemplateForDisplay } from "@/lib/sidebar/sidebarDdlTemplate";
import { qualifiedNameForSidebarNode } from "@/lib/sidebar/sidebarTableNameCopy";
import { applyTableDdlPreviewPreferences } from "@/lib/sql/ddlDisplay";
import { shouldExportPortableDdl } from "@/lib/sql/ddlPreferences";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { formatSqlForDisplay, sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { pasteTableModeCopiesData, tableDataCopyColumnOptions } from "@/lib/table/tableClipboard";
import { buildTableDeleteTemplate, buildTableInsertTemplate, buildTableSelectTemplate, buildTableUpdateTemplate, insertTemplatePrimaryKeyConflicts } from "@/lib/table/tableSqlTemplates";
import { buildTableStructureCopyText } from "@/lib/table/tableStructureCopy";
import { buildViewDdl } from "@/lib/table/viewDdl";
import * as api from "./host";

export { answer, questions } from "./host";

let reply: Promise<string>;

/** Start on a request. It waits while there are questions. */
export function prepare(json: string): void {
  const request = JSON.parse(json);
  reply = actions[request.action as keyof typeof actions](request).then((result) => JSON.stringify(result));
}

export const prepared = () => reply;

const actions = { template, ddl, names, document, structure, clone };

const objectTypes = { VIEW: "VIEW", MATERIALIZED_VIEW: "MATERIALIZED_VIEW" } as Record<string, any>;
const place = (table: any) => [table.connectionId, table.database, table.schema || table.database, table.name] as const;
const columnsOf = (table: any) => api.getColumns(...place(table));

/** presentMultiTableSqlTemplate of SidebarTreeRuntimeHost.vue, and what it calls. */
async function template({ connection, identifierQuote, settings, tables, kind, rows = 1 }: any) {
  const build = { SELECT: buildTableSelectTemplate, INSERT: buildTableInsertTemplate, UPDATE: buildTableUpdateTemplate, DELETE: buildTableDeleteTemplate }[kind as "SELECT"];
  const columns = await Promise.all(tables.map((table: any) => columnsOf(table).catch(() => [])));
  const parts = tables.map((table: any, index: number) =>
    build({
      databaseType: effectiveDatabaseTypeForConnection(connection),
      driverProfile: connection.driver_profile,
      identifierQuote,
      database: table.database,
      schema: table.schema || table.database,
      includeDatabaseName: settings.generateSqlIncludeDatabaseName ?? false,
      defaultSchema: connection.default_schema,
      quoteIdentifiers: settings.generateSqlQuoteIdentifiers ?? true,
      quoteFoldingDatabaseType: quoteFoldingDatabaseTypeForConnection(connection),
      keywordCase: settings.sqlFormatter?.keywordCase,
      tableName: table.name,
      columns: columns[index],
      tableType: table.tableType,
      rowCount: rows,
    }),
  );
  const conflicts = kind === "INSERT" ? columns.flatMap((list) => insertTemplatePrimaryKeyConflicts(list, rows)).map(({ column }) => column) : [];
  return { sql: parts.length === 1 ? parts[0] : joinExportedDdls(parts), conflicts };
}

/** presentSidebarDdlTemplate of SidebarTreeRuntimeHost.vue. */
async function ddl({ connection, identifierQuote, settings, tables }: any) {
  const type = effectiveDatabaseTypeForConnection(connection);
  const dialect = sqlFormatDialectForDbType(type);
  const folding = sqlFormatDialectForDbType(quoteFoldingDatabaseTypeForConnection(connection) ?? type);
  const sql = await buildSidebarDdlTemplateSql(
    tables,
    async (table: any) => {
      if (table.kind !== "VIEW") return api.getTableDisplayDdl(...place(table), objectTypes[table.kind]);
      const { source } = await api.getObjectSource(...place(table), "VIEW");
      return buildViewDdl({ databaseType: type, schema: table.schema || table.database, name: table.name, source, identifierQuote });
    },
    async (text, table: any) =>
      formatSidebarDdlTemplateForDisplay(
        await formatSqlForDisplay(text, dialect, settings.sqlFormatter),
        dialect,
        type,
        settings.generateSqlIncludeDatabaseName ?? false,
        table.database,
        settings.generateSqlQuoteIdentifiers ?? true,
        { includeDdlStorage: settings.includeDdlStorage ?? false, compactDdlSql: settings.compactDdlSql ?? true },
        undefined,
        folding,
      ),
  );
  return { sql, conflicts: [] };
}

/** copyQualifiedName of SidebarTreeRuntimeHost.vue. */
async function names({ connection, identifierQuote, tables }: any) {
  const options = { databaseType: effectiveDatabaseTypeForConnection(connection), driverProfile: connection.driver_profile, identifierQuote };
  return tables.map((table: any) => qualifiedNameForSidebarNode({ id: "", type: table.kind.toLowerCase(), label: table.name, connectionId: table.connectionId, database: table.database, schema: table.schema || undefined }, options));
}

/** buildStructureCopyText of useSidebarTreeExportRuntime.ts. */
async function document({ connection, tables, format, labels }: any) {
  const type = effectiveDatabaseTypeForConnection(connection);
  const columns = await Promise.all(tables.map(columnsOf));
  const targets = tables.map((table: any, index: number) => ({
    name: table.schema ? `${table.schema}.${table.name}` : table.name,
    columns: columns[index],
    columnType: (column: any) => displayColumnDataType(type, column.data_type),
  }));
  return buildTableStructureCopyText(format, targets, (key) => labels[key.slice(key.lastIndexOf(".") + 1)] ?? key);
}

/** loadStructurePreview of useSidebarTreeExportRuntime.ts. */
async function structure({ connection, identifierQuote, settings, tables, preferences }: any) {
  const type = effectiveDatabaseTypeForConnection(connection);
  const storage = supportsDdlStoragePreference(type);
  const parts: string[] = [];
  for (const table of tables) {
    const portable = shouldExportPortableDdl(type, table.kind === "TABLE", preferences.includeDdlStorage);
    const text = await api.getTableDdl(...place(table), objectTypes[table.kind], portable, storage && preferences.separateDdlIndexes, table.schema || undefined);
    parts.push(
      applyTableDdlPreviewPreferences(text, type, preferences, {
        dialect: sqlFormatDialectForDbType(type),
        schema: table.schema || undefined,
        quoteIdentifiers: settings.generateSqlQuoteIdentifiers ?? true,
        identifierQuote,
      }),
    );
  }
  const options = [...(storage ? ["compactDdlSql", "includeDdlStorage", "separateDdlIndexes"] : []), ...(supportsDdlSchemaPreference(type) ? ["includeDdlSchema"] : [])];
  return { sql: joinExportedDdls(parts), options };
}

/** The statements of confirmPasteTableImpl of SidebarTreeRuntimeHost.vue, by table. */
async function clone({ connection, identifierQuote, tables, mode }: any) {
  const type = effectiveDatabaseTypeForConnection(connection);
  const copies = pasteTableModeCopiesData(mode);
  return Promise.all(
    tables.map(async (table: any) => {
      const where = { databaseType: type, schema: table.schema || undefined, sourceName: table.name, targetName: table.target, identifierQuote };
      let columns;
      let create = "";
      if (mode !== "data-only") {
        const plan = await buildDuplicateTableStructurePlan({ ...where, connectionId: table.connectionId, database: table.database, tableComment: table.comment || undefined, copyData: copies });
        if (plan.oceanbaseClone) throw new Error("This client cannot clone a table of OceanBase in Oracle mode yet.");
        create = plan.sql;
        columns = plan.sourceColumns;
      }
      let fill = "";
      if (copies) {
        const options = tableDataCopyColumnOptions(type, columns ?? (await api.getColumns(table.connectionId, table.database, table.schema || "", table.name)));
        if (!options.columns.length) throw new Error("No writable columns available for table data copy.");
        fill = await buildCopyTableDataSql({ ...where, normalizeNewTargetName: mode === "structure-and-data", ...options });
      }
      return { create, fill };
    }),
  );
}
