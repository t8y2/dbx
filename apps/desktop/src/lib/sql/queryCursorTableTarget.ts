import { physicalColumnNavigationSource } from "@/lib/sql/semantic/model";
import type { SqlSemanticModel } from "@/lib/sql/semantic/types";
import { isDorisFamilyCatalogCapable, isSchemaAware, isSingleDatabase, normalizeDorisExternalCatalogName } from "@/lib/database/databaseFeatureSupport";
import { connectionObjectTreeNodeSchema, connectionUsesConnectionRootSchemaMode, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { extractIdentifierPartsAt, isSqlKeyword, sqlObjectNavigationTarget, type ExtractedSqlIdentifierPart, type SqlObjectNavigationTarget, type SqlObjectNavigationType } from "@/lib/sql/sqlNavigation";
import type { ActiveTabSidebarTarget } from "@/lib/sidebar/sidebarActiveTabTarget";
import type { SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import type { DatabaseType, QueryTab, TreeNode } from "@/types/database";

export interface QueryCursorTableCandidate {
  catalogFromQualifier?: boolean;
  catalog?: string;
  connectionId: string;
  database: string;
  schema?: string;
  tableName: string;
}

export interface QueryTableCandidateAtPositionInput {
  connectionId: string;
  database: string;
  schema?: string;
  databaseType?: DatabaseType;
  sql: string;
  position: number;
}

export interface QueryContextObjectTarget extends SqlObjectNavigationTarget {
  comment?: string;
  commentReference?: { name: string; schema?: string };
}

export type QueryContextObjectAction = "view-data" | "peek-table-structure" | "edit-table-structure" | "import-data" | "edit-view" | "view-source" | "view-ddl";

export type QueryContextObjectRoute =
  | { event: "viewTableData"; payload: [target: SqlObjectNavigationTarget] }
  | { event: "peekTableStructure"; payload: [target: QueryContextObjectTarget] }
  | { event: "editTableStructure"; payload: [target: SqlObjectNavigationTarget] }
  | { event: "importTableData"; payload: [target: SqlObjectNavigationTarget] }
  | { event: "openObjectSource"; payload: [target: SqlObjectNavigationTarget, initialEditing: boolean] }
  | { event: "viewTableDdl"; payload: [target: SqlObjectNavigationTarget] };

export interface QueryContextObjectActionsOptions {
  canImportData?: boolean;
}

export function extractQualifiedIdentifierPartsAt(sql: string, pos: number) {
  let parts = extractIdentifierPartsAt(sql, pos);
  // CodeMirror can report the boundary immediately after the clicked token;
  // retain the legacy behavior that treats that boundary as part of the identifier.
  if (parts.length === 0 && pos > 0) parts = extractIdentifierPartsAt(sql, pos - 1);
  const last = parts[parts.length - 1];
  if (!last || (!last.quoted && isSqlKeyword(last.value))) return [];
  return parts;
}

export function queryCursorTableCandidate(tab: QueryTab | undefined | null, databaseType?: DatabaseType): QueryCursorTableCandidate | null {
  if (!tab || tab.mode !== "query" || !tab.connectionId || !tab.database) return null;

  const cursor = tab.editorSelection?.head ?? tab.editorSelection?.anchor ?? tab.sql.length;
  const candidate = queryTableCandidateAtSqlPosition({
    connectionId: tab.connectionId,
    database: tab.database,
    schema: tab.schema,
    databaseType,
    sql: tab.sql,
    position: cursor,
  });
  return candidate && tab.catalog && !candidate.catalogFromQualifier ? { ...candidate, catalog: tab.catalog } : candidate;
}

export function queryTableCandidateAtSqlPosition(input: QueryTableCandidateAtPositionInput): QueryCursorTableCandidate | null {
  return queryTableCandidateFromIdentifierParts(input, extractQualifiedIdentifierPartsAt(input.sql, input.position));
}

export function queryColumnDdlTarget(input: Omit<QueryTableCandidateAtPositionInput, "sql" | "position">, model: SqlSemanticModel): SqlObjectNavigationTarget | null {
  const { sql, cursor: position } = model;
  const parts = extractQualifiedIdentifierPartsAt(sql, position);
  const column = parts[parts.length - 1];
  if (!column) return null;
  const source = physicalColumnNavigationSource(model, parts.length > 1);
  if (!source?.qualifiedName) return null;
  const table = queryTableCandidateFromIdentifierParts(
    input,
    source.qualifiedName.parts.map((part) => ({ value: part.name, quoted: !!part.quote })),
  );
  if (!table) return null;
  return { name: table.tableName, database: table.database, schema: table.schema, ...(table.catalogFromQualifier ? { catalog: table.catalog, catalogFromQualifier: true } : {}), ddlColumn: { name: column.value, quoted: column.quoted } };
}

function queryTableCandidateFromIdentifierParts(input: Omit<QueryTableCandidateAtPositionInput, "sql" | "position">, identifiers: readonly ExtractedSqlIdentifierPart[]): QueryCursorTableCandidate | null {
  const dialect = sqlSemanticDialectFor({ databaseType: input.databaseType });
  // View-data SQL quotes resolved names, so fold only unquoted input exactly as the database does before quoting it again.
  const parts = identifiers.map((part) => dialect.normalizeIdentifier(part.value, part.quoted));
  if (parts.length === 0) return null;

  const tableName = parts[parts.length - 1];
  let database = input.database;
  let schema = input.schema;

  if (parts.length >= 3 && isDorisFamilyCatalogCapable(input.databaseType)) {
    return { connectionId: input.connectionId, catalog: normalizeDorisExternalCatalogName(parts[parts.length - 3]), catalogFromQualifier: true, database: parts[parts.length - 2], tableName };
  }
  if (parts.length >= 3) {
    database = parts[parts.length - 3];
    schema = parts[parts.length - 2];
  } else if (parts.length === 2) {
    if (input.databaseType && !isSchemaAware(input.databaseType) && !isSingleDatabase(input.databaseType)) {
      database = parts[0];
      schema = undefined;
    } else {
      schema = parts[0];
    }
  }

  return { connectionId: input.connectionId, database, schema, tableName };
}

export function queryTableNavigationTargetAtSqlPosition(input: QueryTableCandidateAtPositionInput, target: SqlObjectNavigationTarget): SqlObjectNavigationTarget {
  const parts = extractQualifiedIdentifierPartsAt(input.sql, input.position);
  if (parts.length < 2) return sqlObjectNavigationTarget(target);

  const candidate = queryTableCandidateAtSqlPosition(input);
  if (!candidate) return sqlObjectNavigationTarget(target);

  // Preserve authoritative metadata casing when the resolved target already names the same schema.
  const schema = target.schema && candidate.schema && sameIdentifier(target.schema, candidate.schema) ? target.schema : candidate.schema;
  return sqlObjectNavigationTarget({
    ...target,
    database: candidate.database,
    ...(candidate.catalogFromQualifier ? { catalog: candidate.catalog, catalogFromQualifier: true } : {}),
    schema,
  });
}

export function resolveQueryContextCandidateDatabase(candidate: QueryCursorTableCandidate, databases: readonly string[]): QueryCursorTableCandidate {
  const database = databases.find((name) => sameIdentifier(name, candidate.database));
  return database && database !== candidate.database ? { ...candidate, database } : candidate;
}

export function resolveQueryContextObjectTarget(candidate: QueryCursorTableCandidate, tables: readonly SqlCompletionTable[], preferredSchema?: string, exactIdentifiers = false): QueryContextObjectTarget {
  const matches = exactIdentifiers ? Object.is : sameIdentifier;
  const nameMatches = tables.filter((table) => matches(table.name, candidate.tableName));
  // An unqualified name is ambiguous across schemas. When the SQL did not name a
  // schema, prefer the query tab's schema (or the connection default) instead of
  // the first cache entry: otherwise a view in the current schema can be resolved
  // as a same-named table in another schema (#12865). An explicit schema in the
  // SQL still wins.
  const match = candidate.schema
    ? (nameMatches.find((table) => matches(table.schema, candidate.schema)) ?? nameMatches.find((table) => !table.schema))
    : preferredSchema
      ? (nameMatches.find((table) => matches(table.schema, preferredSchema)) ?? nameMatches.find((table) => !table.schema) ?? nameMatches[0])
      : nameMatches[0];
  // Oracle synonyms complete under their own name but navigate to the object
  // they resolve to; otherwise a synonym of a view would offer table actions and
  // "edit view" would query the synonym as if it were a view (#15752).
  const resolvedTarget = match?.target;
  const target = sqlObjectNavigationTarget({
    name: resolvedTarget?.name ?? match?.name ?? candidate.tableName,
    database: candidate.database,
    ...(candidate.catalogFromQualifier ? { catalog: candidate.catalog, catalogFromQualifier: true } : {}),
    schema: resolvedTarget?.schema ?? match?.schema ?? candidate.schema,
    type: resolvedTarget?.type ?? match?.type,
  });
  if (!match?.comment || resolvedTarget) return target;
  const recased = !exactIdentifiers && (candidate.tableName !== target.name || (candidate.schema && candidate.schema !== target.schema));
  return { ...target, comment: match.comment, ...(recased ? { commentReference: { name: candidate.tableName, schema: candidate.schema } } : {}) };
}

export function queryContextObjectActions(type?: SqlObjectNavigationType, options?: QueryContextObjectActionsOptions): QueryContextObjectAction[] {
  if (type === "view" || type === "materialized_view") {
    return ["view-data", "peek-table-structure", "edit-view", "view-source", "view-ddl"];
  }
  // Unknown metadata preserves the historical table actions so cold caches still expose entry points;
  // Data Import shares that menu entry for table and uncached candidates, then verifies the target against
  // live connection metadata when invoked before opening the write wizard.
  const canOfferImport = (type === undefined || type === "table") && Boolean(options?.canImportData);
  return ["view-data", "peek-table-structure", "edit-table-structure", ...(canOfferImport ? (["import-data"] as const) : []), "view-ddl"];
}

export function queryContextObjectRoute(action: QueryContextObjectAction, context: QueryContextObjectTarget): QueryContextObjectRoute {
  if (action === "peek-table-structure") return { event: "peekTableStructure", payload: [context] };
  const { comment: _comment, commentReference: _commentReference, ...target } = context;
  switch (action) {
    case "view-data":
      return { event: "viewTableData", payload: [target] };
    case "edit-table-structure":
      return { event: "editTableStructure", payload: [target] };
    case "import-data":
      return { event: "importTableData", payload: [target] };
    case "edit-view":
      return { event: "openObjectSource", payload: [target, true] };
    case "view-source":
      return { event: "openObjectSource", payload: [target, false] };
    case "view-ddl":
      return { event: "viewTableDdl", payload: [target] };
  }
}

export function qualifiedTableNameAtSqlPosition(sql: string, pos: number): string | null {
  const parts = extractQualifiedIdentifierPartsAt(sql, pos).map((part) => part.value);
  if (parts.length === 0) return null;
  return parts.join(".");
}

export function queryContextTargetFromCandidate(tab: QueryTab | undefined | null, candidate?: QueryCursorTableCandidate | null): ActiveTabSidebarTarget | null {
  if (!tab || tab.mode !== "query" || !tab.connectionId || !tab.database) return null;
  return {
    type: "query-context",
    connectionId: tab.connectionId,
    catalog: candidate?.catalogFromQualifier ? candidate.catalog : tab.catalog,
    database: candidate?.database || tab.database,
    schema: candidate?.schema ?? tab.schema,
  };
}

function sameIdentifier(left: string | undefined, right: string | undefined): boolean {
  return (left || "").toLowerCase() === (right || "").toLowerCase();
}

function nodeMatchesCandidate(node: TreeNode, candidate: QueryCursorTableCandidate, matchAnyDatabase = false): boolean {
  if (node.type !== "table" && node.type !== "view" && node.type !== "materialized_view") return false;
  if (node.connectionId !== candidate.connectionId) return false;
  if ((node.catalog || undefined) !== (candidate.catalog || undefined)) return false;
  if (!matchAnyDatabase && !sameIdentifier(node.database, candidate.database)) return false;
  if (candidate.schema && !sameIdentifier(node.schema || node.database, candidate.schema)) return false;
  return sameIdentifier(node.label, candidate.tableName);
}

export function findLoadedTableTargetForCandidate(nodes: readonly TreeNode[], candidate: QueryCursorTableCandidate, options?: { matchAnyDatabase?: boolean }): ActiveTabSidebarTarget | null {
  for (const node of nodes) {
    if (nodeMatchesCandidate(node, candidate, options?.matchAnyDatabase)) {
      return {
        type: "table",
        connectionId: candidate.connectionId,
        database: node.database || candidate.database,
        ...(node.catalog ? { catalog: node.catalog } : {}),
        schema: node.schema || candidate.schema,
        tableName: node.label,
      };
    }

    if (node.children) {
      const found = findLoadedTableTargetForCandidate(node.children, candidate, options);
      if (found) return found;
    }
  }

  return null;
}

function findLoadedSchemaNode(nodes: readonly TreeNode[], connectionId: string, schema: string): TreeNode | null {
  for (const node of nodes) {
    if (node.type === "schema" && node.connectionId === connectionId && sameIdentifier(node.database, schema) && sameIdentifier(node.schema || node.label, schema)) {
      return node;
    }
    if (node.children) {
      const found = findLoadedSchemaNode(node.children, connectionId, schema);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Resolves the effective schema name for locating in connection-root-schema trees
 * (Oracle, Dameng, OceanBase Oracle), falling back from service/DB name to login user.
 */
export function resolveConnectionRootLocateSchema(nodes: readonly TreeNode[], connectionId: string | undefined, candidateSchema: string | undefined, connection?: JdbcDialectConnection & { username?: string }): string {
  if (!connectionId) return candidateSchema || "";
  if (candidateSchema) {
    const schemaNode = findLoadedSchemaNode(nodes, connectionId, candidateSchema);
    if (schemaNode) return schemaNode.schema || schemaNode.label;
  }
  const loginSchema = connection?.username?.trim();
  if (loginSchema) {
    const loginNode = findLoadedSchemaNode(nodes, connectionId, loginSchema);
    if (loginNode) return loginNode.schema || loginNode.label;
    return loginSchema;
  }
  return candidateSchema || "";
}

export function sidebarLocateSchema(connection: JdbcDialectConnection | undefined, database: string, schema?: string): string | undefined {
  // Some drivers report the database name in the schema field even on a flat tree.
  return schema && sameIdentifier(schema, database) ? connectionObjectTreeNodeSchema(connection, database, schema) : schema;
}

/** Align locate candidates with the sidebar tree's namespace model. */
export function normalizeLocateCandidate(candidate: QueryCursorTableCandidate, nodes: readonly TreeNode[], connection?: JdbcDialectConnection & { username?: string }): QueryCursorTableCandidate {
  if (!connectionUsesConnectionRootSchemaMode(connection)) {
    const schema = sidebarLocateSchema(connection, candidate.database, candidate.schema);
    return schema === candidate.schema ? candidate : { ...candidate, schema };
  }
  if (candidate.schema) {
    return { ...candidate, database: candidate.schema };
  }
  const loadedMatch = findLoadedTableTargetForCandidate(nodes, candidate, { matchAnyDatabase: true });
  if (loadedMatch && loadedMatch.type === "table") {
    return {
      ...candidate,
      database: loadedMatch.database,
      schema: loadedMatch.schema || loadedMatch.database,
    };
  }
  const resolvedSchema = resolveConnectionRootLocateSchema(nodes, candidate.connectionId, candidate.database, connection);
  return resolvedSchema ? { ...candidate, database: resolvedSchema, schema: resolvedSchema } : candidate;
}

export function resolveLoadedLocateTarget(nodes: readonly TreeNode[], target: ActiveTabSidebarTarget, candidate: QueryCursorTableCandidate | null, connection?: JdbcDialectConnection): ActiveTabSidebarTarget | null {
  if (!candidate) return target;
  return findLoadedTableTargetForCandidate(nodes, candidate) ?? (!candidate.schema && connectionUsesConnectionRootSchemaMode(connection) ? findLoadedTableTargetForCandidate(nodes, candidate, { matchAnyDatabase: true }) : null);
}
