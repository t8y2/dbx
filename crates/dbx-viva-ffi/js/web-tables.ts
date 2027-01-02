// The entry of web-tables.js: what the web client's menus of tables write, made by its own
// code. tables.rs runs it and answers what it asks of the database.
import { connectionObjectTreeQuerySchema, connectionUsesDatabaseObjectTreeMode, connectionUsesTreeSchemaMode, effectiveDatabaseTypeForConnection, quoteFoldingDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { buildCopyTableDataSql, buildDuplicateTableStructurePlan, supportsSchemaComment } from "@/lib/database/dbAdminSql";
import { canDropDatabaseNode } from "@/lib/database/databaseBrowserActions";
import { canConfigureVisibleSchemasForTreeNode, supportsConnectionQueryActions, supportsDataDictionary, supportsDatabaseSearch, supportsObjectBrowserTreeNode, supportsSchemaDiagram, supportsSqlFileExecution, supportsTableTruncate } from "@/lib/database/databaseFeatureSupport";
import { loadDatabaseDdl, supportsShowCreateDatabase } from "@/lib/database/databaseDdl";
import { canCreateDatabaseNodeNamespace, connectionNamespaceCreationTarget } from "@/lib/database/databaseNamespaceCreation";
import { sidebarObjectKindsForDatabase } from "@/lib/database/databaseObjectCapabilities";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { isNativePostgresProfile } from "@/lib/connection/postgresProfile";
import { sidebarObjectTemplateForGroup } from "@/lib/sidebar/databaseObjectTemplates";
import { connectionCanConfigureSidebarVisibleDatabases } from "@/lib/sidebar/sidebarVisibleFilterMenu";
import { buildDatabaseTableEmptyPlan, buildMysqlTableMutationSql } from "@/lib/sidebar/databaseTableEmpty";
import { generateModel, MODEL_RENDERERS } from "@/lib/model/modelRendererRegistry";
import { modelShapeFromTable, pascalCase, type DatabaseModelShape } from "@/lib/model/modelShape";
import { normalizeModelTemplates, renderModelTemplate } from "@/lib/model/modelTemplates";
import { executeMysqlDatabaseRename, prepareMysqlDatabaseRename } from "@/lib/table/mysqlDatabaseRename";
import { supportsDatabaseRename, supportsObjectRename } from "@/lib/table/objectRenameSql";
import { editableDatabasePropertyGroups } from "@/lib/database/databasePropertyEditing";
import { canClearDefaultDatabase } from "@/lib/database/defaultDatabase";
import { displayColumnDataType } from "@/lib/database/postgresTypeDisplay";
import { joinExportedDdls } from "@/lib/export/ddlExport";
import { buildSidebarDdlTemplateSql, formatSidebarDdlTemplateForDisplay } from "@/lib/sidebar/sidebarDdlTemplate";
import { qualifiedNameForSidebarNode } from "@/lib/sidebar/sidebarTableNameCopy";
import { applyTableDdlPreviewPreferences, ddlFormatDialectFor, ddlQuoteFoldingDialectFor, formatDdlForDisplay } from "@/lib/sql/ddlDisplay";
import { applyDdlTextPreferences, shouldExportPortableDdl } from "@/lib/sql/ddlPreferences";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { ddlTextPreferencesFrom, resolveInitialDdlDisplayMode } from "@/lib/sql/ddlTextPreferences";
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

const actions = { template, viewer, layout, ddl, names, document, structure, clone, menus, objectTemplate, eachTable, renameDatabase, databaseDdl, model, modelTemplate, viewDdl };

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

/** loadDdl of DdlViewDialog.vue. */
async function viewer({ connection, identifierQuote, settings, tables }: any) {
  const [table] = tables;
  const type = effectiveDatabaseTypeForConnection(connection);
  const ddl = await api.getTableDisplayDdl(...place(table), objectTypes[table.kind]);
  const dialect = ddlFormatDialectFor({ databaseType: type });
  const schema = table.schema || undefined;
  const quoteIdentifiers = settings.generateSqlQuoteIdentifiers ?? true;
  const formatted = await formatDdlForDisplay(
    ddl,
    {
      dialect,
      databaseType: type,
      database: table.database,
      schema,
      identifierQuote,
      includeDatabaseName: supportsDdlSchemaPreference(type) ? true : (settings.generateSqlIncludeDatabaseName ?? false),
      quoteIdentifiers,
      quoteFoldingDialect: ddlQuoteFoldingDialectFor({ connection, databaseType: type }),
    },
    settings.sqlFormatter,
  );
  const show = (sql: string) => applyDdlTextPreferences(sql, type, ddlTextPreferencesFrom(settings), { dialect, schema, quoteIdentifiers, identifierQuote });
  return { original: show(ddl), formatted: show(formatted) };
}

/** loadSource of ObjectSourceDialog.vue, which shows a source laid out. */
async function layout({ connection, settings, sql }: any) {
  return { sql: await formatSqlForDisplay(sql, sqlFormatDialectForDbType(effectiveDatabaseTypeForConnection(connection)), settings.sqlFormatter), conflicts: [] };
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

/** The text DdlViewDialog.vue shows first for a table: formatted as the settings say, which
 * also leaves out the name of the database, or as the server has it. */
async function viewDdl({ connection, identifierQuote, settings, tables: [table], ddl }: any) {
  const type = effectiveDatabaseTypeForConnection(connection);
  const dialect = sqlFormatDialectForDbType(type);
  const quoteIdentifiers = settings.generateSqlQuoteIdentifiers ?? true;
  // What the switches of the DDL settings leave in is applied to either form.
  const shown = (sql: string) => applyDdlTextPreferences(sql, type, ddlTextPreferencesFrom(settings), { dialect, quoteIdentifiers, identifierQuote });
  if (resolveInitialDdlDisplayMode(settings.ddlDisplayMode, type) === "original") return shown(ddl);
  const formatted = await formatDdlForDisplay(
    ddl,
    {
      dialect,
      databaseType: type,
      database: table.database,
      schema: table.schema || undefined,
      identifierQuote,
      includeDatabaseName: supportsDdlSchemaPreference(type) ? true : (settings.generateSqlIncludeDatabaseName ?? false),
      quoteIdentifiers,
      quoteFoldingDialect: sqlFormatDialectForDbType(quoteFoldingDatabaseTypeForConnection(connection) ?? type),
      excludeDdlStorage: !(settings.includeDdlStorage ?? false),
      compactDdlSql: settings.compactDdlSql ?? true,
    },
    settings.sqlFormatter,
  );
  return shown(formatted);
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

const objectGroups: Record<string, string> = { PROCEDURE: "group-procedures", FUNCTION: "group-functions", TRIGGER: "group-triggers", EVENT: "group-events", SEQUENCE: "group-sequences" };

/** Servers of this type whose tables are not emptied like those of MySQL, as in useDatabaseTableEmpty.ts. */
const unlikeMysql = new Set(["doris", "selectdb", "starrocks", "manticoresearch"]);

/** Which entries the menus have: the conditions of buildDatabaseSidebarMenu and the others of
 * SidebarTreeRuntimeHost.vue, for a node of each kind. */
async function menus({ connection }: any) {
  const type = effectiveDatabaseTypeForConnection(connection);
  const raw = connection.db_type;
  const writes = !connectionIsEffectivelyReadOnly(connection);
  const queries = supportsConnectionQueryActions(type);
  const creates = connectionNamespaceCreationTarget(connection);
  const node = (kind: any): any => ({ id: "", type: kind, label: "x", connectionId: connection.id, database: "x", schema: kind === "database" ? undefined : "x" });
  const entries = (conditions: Record<string, unknown>) => Object.keys(conditions).filter((name) => conditions[name]);
  const place = (kind: "database" | "schema") => ({
    defaultQuery: queries,
    diagram: supportsSchemaDiagram(type),
    search: supportsDatabaseSearch(type),
    dictionary: supportsDataDictionary(type),
    sqlFile: supportsSqlFileExecution(type),
    sequence: !!sidebarObjectTemplateForGroup(connection, node(kind)),
  });
  const database = node("database");
  return {
    connection: entries({ defaultQuery: queries, visible: connectionCanConfigureSidebarVisibleDatabases(raw), createDatabase: creates === "database" || creates === "special", attach: creates === "attach" }),
    database: entries({
      ...place("database"),
      filter: (supportsObjectBrowserTreeNode(raw, "database") || supportsObjectBrowserTreeNode(raw, "schema")) && sidebarObjectKindsForDatabase(type).includes("TABLE"),
      rowSecurity: type === "postgres",
      ddl: supportsShowCreateDatabase(connection),
      setDefault: type !== "cloudflare-d1",
      clearDefault: type !== "cloudflare-d1" && canClearDefaultDatabase(type),
      charset: editableDatabasePropertyGroups(connection, database).includes("charsetCollation"),
      comment: editableDatabasePropertyGroups(connection, database).includes("databaseComment"),
      rename: writes && supportsDatabaseRename(raw, connection.driver_profile),
      createDatabase: creates === "database" || creates === "special",
      createSchema: canCreateDatabaseNodeNamespace(connection, database) && !connectionUsesDatabaseObjectTreeMode(connection),
      visibleSchemas: canConfigureVisibleSchemasForTreeNode(raw, "database", "x"),
      eachTable: writes && raw === "mysql" && !unlikeMysql.has((connection.driver_profile ?? "").toLowerCase()),
      drop: canDropDatabaseNode(database, connection),
    }),
    schema: entries({
      ...place("schema"),
      aggregates: type === "postgres",
      rowSecurity: type === "postgres",
      rename: isNativePostgresProfile(raw, connection.driver_profile) && writes,
      comment: writes && supportsSchemaComment(type),
      visibleSchemas: canConfigureVisibleSchemasForTreeNode(raw, "schema", "x"),
      drop: (connectionUsesTreeSchemaMode(connection) || type === "dameng") && !connectionUsesDatabaseObjectTreeMode(connection),
    }),
    truncates: supportsTableTruncate(type),
    // What the group of a kind of objects can begin with, and what of a table can be renamed.
    templates: Object.keys(objectGroups).filter((kind) => (kind === "EVENT" ? type === "mysql" : sidebarObjectTemplateForGroup(connection, node(objectGroups[kind])))),
    renames: ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION"].filter((kind) => supportsObjectRename(type, kind as any)),
  };
}

/** createSidebarObjectTemplate of SidebarTreeRuntimeHost.vue. */
async function objectTemplate({ connection, kind, database, schema, table }: any) {
  const node: any = { type: objectGroups[kind], database, schema: schema || undefined, tableName: table || undefined };
  return sidebarObjectTemplateForGroup(connection, node)?.sql ?? "";
}

/** The statements of requestDatabaseTables of useDatabaseTableEmpty.ts, those that refer to others first. */
async function eachTable({ connection, database, operation }: any) {
  const outside = await api.executeQuery(connection.id, database, "SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = DATABASE() AND TABLE_SCHEMA <> DATABASE() LIMIT 1");
  if (outside.rows.length) throw new Error("The database has foreign-key references from another database; the operation was stopped.");
  const plan = await buildDatabaseTableEmptyPlan({
    database,
    foreignKeysByTable: await api.listForeignKeysForDatabase(connection.id, database, database),
    listTables: () => api.listObjects(connection.id, database, database, ["TABLE"]),
    buildSql: async (table) => buildMysqlTableMutationSql(operation, database, table.name),
  }).catch((error) => {
    const tables = error.tables?.join(", ");
    if (error.reason === "cycle") throw new Error(`Foreign-key cycle detected; the operation was stopped for: ${tables}`);
    if (error.reason === "scope") throw new Error(`The table list contains objects outside the selected database: ${tables}`);
    throw error;
  });
  return plan.map((item) => item.sql);
}

/** Write what renames a database of MySQL, or do it: it has no statement for that. */
async function renameDatabase({ connection, database, newName, run }: any) {
  const plan = await prepareMysqlDatabaseRename({ connectionId: connection.id, oldName: database, newName });
  if (run) await executeMysqlDatabaseRename(plan);
  return { sql: plan.previewSql, grantees: plan.inventory.grantees };
}

/** openDatabaseDdl of SidebarTreeRuntimeHost.vue. */
async function databaseDdl({ connection, database }: any) {
  return loadDatabaseDdl({ connectionId: connection.id, database, connection });
}

/** The languages ModelGenerateDialog.vue lists first. */
const firstModels = ["rust-struct", "go-struct", "java", "typescript", "pydantic", "python-dataclass", "php"];
const modelRank = (id: string) => firstModels.indexOf(id) + 1 || firstModels.length + 1;

/** load of useModelGenerationRuntime.ts, and everything ModelGenerateDialog.vue shows of it. */
async function model({ connection, settings, tables: [table] }: any) {
  const schema = connectionObjectTreeQuerySchema(connection, table.database, table.schema || undefined);
  const columns = await api.getColumns(table.connectionId, table.database, schema, table.name);
  const shape = modelShapeFromTable({ label: table.name, schema: table.schema || undefined, comment: table.comment } as any, columns, effectiveDatabaseTypeForConnection(connection));
  return {
    shape,
    className: pascalCase(table.name),
    unknownTypes: shape.columns.some((column) => column.normalizedType === "unknown"),
    formats: [...MODEL_RENDERERS]
      .sort((a, b) => modelRank(a.id) - modelRank(b.id))
      .map(({ id, label, extension }) => ({ id, label, extension, code: generateModel(shape, id), commented: generateModel(shape, id, { includeHeaderComments: true }) })),
    templates: normalizeModelTemplates(settings.modelGenerationTemplates).map((template) => ({ ...template, ...fill(template.body, shape) })),
  };
}

/** What a template of the user writes, or what is wrong with it. */
function fill(body: string, shape: DatabaseModelShape) {
  try {
    return { code: renderModelTemplate(body, shape), error: "" };
  } catch (reason) {
    return { code: "", error: String(reason) };
  }
}

async function modelTemplate({ shape, body }: { shape: DatabaseModelShape; body: string }) {
  return fill(body, shape);
}
