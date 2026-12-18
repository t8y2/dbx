import { safeLocalStorageGet, safeLocalStorageKeys, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { effectiveDatabaseTypeForConnection, metadataSchemaForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { isSchemaAware } from "@/lib/database/databaseFeatureSupport";
import type { ColumnInfo, DatabaseType } from "@/types/database";
import { DBX_NEO4J_ELEMENT_ID_COLUMN, DBX_ROWID_COLUMN, DBX_TDENGINE_TBNAME_COLUMN, usesSyntheticRowIdKey } from "@/lib/table/tableEditing";

const STORAGE_PREFIX = "dbx-table-virtual-row-identifier:";
const CLEARED_PREFIX = `${STORAGE_PREFIX}cleared:`;
const STORAGE_VERSION = 1;

// Engines with custom save/locator paths that build predicates from a single
// physical identity (Salesforce REST Id, TDengine tbname/timestamp, Neo4j
// elementId, IoTDB timeseries, Mongo documents). Appending a second predicate
// would silently have no effect or break those builders, so the virtual key
// stays a complete-identifier fallback for keyless tables only.
const ADDITIONAL_VIRTUAL_ROW_IDENTIFIER_UNSUPPORTED_TYPES = new Set<DatabaseType>(["salesforce", "tdengine", "neo4j", "iotdb", "mongodb"]);

export interface VirtualRowIdentifierScope {
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
  tableName: string;
}

interface StoredVirtualRowIdentifier {
  version: number;
  columns: string[];
}

export function virtualRowIdentifierScopeKey(scope: VirtualRowIdentifierScope): string {
  return JSON.stringify([scope.connectionId, scope.database, scope.catalog ?? "", scope.schema ?? "", scope.tableName]);
}

/**
 * Canonical storage scope shared by every surface that reads or writes a
 * virtual key (table-data tabs, query results, joined write targets).
 *
 * Stored keys are addressed by the relation's real namespace: an explicit tab
 * or SQL schema, or the schema the columns report (`resolvedSchema`).
 * Database-only engines (MySQL) fall back to the database name because that is
 * what their metadata requests use. Schema-aware engines resolve unqualified
 * relations in the session's own namespace (PostgreSQL search_path,
 * Oracle/Dameng current owner, SQL Server login default), so the metadata
 * fallback (service/database name, dbo, or blank) is not the relation's owner
 * schema. Query-result metadata requests deliberately send an empty schema, so
 * reading with the raw request scope would miss a key saved by the table-data
 * tab; applying a guessed fallback would silently drop the key instead.
 *
 * A caller with neither a connection config nor a schema (unit tests, pseudo
 * scopes) keeps the plain scope untouched.
 */
export interface VirtualRowIdentifierScopeResolution {
  scope: VirtualRowIdentifierScope;
  /**
   * False when an unqualified relation from a schema-aware engine (for example
   * PostgreSQL search_path, Oracle/Dameng current owner, or SQL Server's login
   * default) has no explicit or resolved_schema yet. Its canonical scope is the
   * ambiguous empty schema older versions stored legacy keys under, so it must
   * not be read, applied, saved or pruned as a confirmed key.
   */
  confirmed: boolean;
}

export function resolveVirtualRowIdentifierScope(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope, resolvedSchema?: string): VirtualRowIdentifierScopeResolution {
  const schema = scope.schema || resolvedSchema || undefined;
  if (!connection && !schema) return { scope: { ...scope }, confirmed: true };
  const type = effectiveDatabaseTypeForConnection(connection);
  // Schema-aware engines resolve an unqualified relation in the session's own
  // namespace, so metadataSchemaForConnection's fallback (service/database name
  // for Oracle/Dameng, dbo for SQL Server, blank for PostgreSQL relatives) is
  // not proof of the relation's owner schema. Keep the ambiguous empty schema
  // unconfirmed until the tab or the columns report the real namespace.
  if (!schema && isSchemaAware(type) && type !== "spanner") return { scope: { ...scope, schema: "" }, confirmed: false };
  const canonical = { ...scope, schema: metadataSchemaForConnection(connection, scope.database, schema) };
  if (!connection || canonical.schema) return { scope: canonical, confirmed: true };
  // Cloud Spanner's default GoogleSQL schema is legitimately empty; other
  // schema-aware engines with an empty canonical schema have not resolved one.
  return { scope: canonical, confirmed: !isSchemaAware(type) || type === "spanner" };
}

export function canonicalVirtualRowIdentifierScope(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope, resolvedSchema?: string): VirtualRowIdentifierScope {
  return resolveVirtualRowIdentifierScope(connection, scope, resolvedSchema).scope;
}

export function virtualRowIdentifierScopeResolutionForColumns(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope, columns?: readonly Pick<ColumnInfo, "resolved_schema">[]): VirtualRowIdentifierScopeResolution {
  return resolveVirtualRowIdentifierScope(connection, scope, columns?.find((column) => column.resolved_schema)?.resolved_schema);
}

/** Canonical scope for a metadata response, using the column-reported schema. */
export function virtualRowIdentifierScopeForColumns(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope, columns?: readonly Pick<ColumnInfo, "resolved_schema">[]): VirtualRowIdentifierScope {
  return virtualRowIdentifierScopeResolutionForColumns(connection, scope, columns).scope;
}

/** Canonical scope only when the relation's schema is actually resolved. */
export function confirmedVirtualRowIdentifierScopeForColumns(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope, columns?: readonly Pick<ColumnInfo, "resolved_schema">[]): VirtualRowIdentifierScope | undefined {
  const resolution = virtualRowIdentifierScopeResolutionForColumns(connection, scope, columns);
  return resolution.confirmed ? resolution.scope : undefined;
}

/**
 * Table data tabs load the key with the schema they send to the metadata
 * request, which for database-only engines such as MySQL is the database name
 * rather than the tab's empty schema. Saving and clearing must use that scope.
 */
export function tableDataVirtualRowIdentifierScope(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope, resolvedSchema?: string): VirtualRowIdentifierScope {
  return canonicalVirtualRowIdentifierScope(connection, scope, resolvedSchema);
}

export function resolveRowIdentifierColumns(requestedColumns: readonly string[], availableColumns: readonly Pick<ColumnInfo, "name">[]): string[] | null {
  if (requestedColumns.length === 0 || availableColumns.length === 0) return null;
  const resolved: string[] = [];

  for (const requested of requestedColumns) {
    const exact = availableColumns.find((column) => column.name === requested);
    const foldedMatches = exact ? [] : availableColumns.filter((column) => column.name.toLowerCase() === requested.toLowerCase());
    const canonical = exact?.name ?? (foldedMatches.length === 1 ? foldedMatches[0]!.name : undefined);
    if (!canonical || resolved.includes(canonical)) return null;
    resolved.push(canonical);
  }

  return resolved;
}

/**
 * Append user-configured virtual columns after the automatic row identifier.
 * Dedupe is case-insensitive per the feature contract, but a case-folded match
 * is only skipped when it names the same available column: PostgreSQL-style
 * quoted identifiers can hold both `ID` and `id` as distinct columns.
 */
export function mergeRowIdentifierColumns(automaticKeys: readonly string[], virtualKeys: readonly string[], availableColumns?: readonly Pick<ColumnInfo, "name">[]): string[] {
  const merged = [...automaticKeys];
  const seenExact = new Set(automaticKeys);
  const seenFolded = new Set(automaticKeys.map((key) => key.toLowerCase()));
  const foldedColumnCounts = new Map<string, number>();
  for (const column of availableColumns ?? []) {
    const folded = column.name.toLowerCase();
    foldedColumnCounts.set(folded, (foldedColumnCounts.get(folded) ?? 0) + 1);
  }

  for (const key of virtualKeys) {
    if (seenExact.has(key)) continue;
    const folded = key.toLowerCase();
    const hasCaseDistinctColumns = (foldedColumnCounts.get(folded) ?? 0) > 1;
    if (seenFolded.has(folded) && !hasCaseDistinctColumns) continue;
    seenExact.add(key);
    seenFolded.add(folded);
    merged.push(key);
  }

  return merged;
}

/**
 * Whether configured virtual columns may be appended to an automatic row
 * identifier. Synthetic locators (`ROWID`, `ctid` column, `elementId`, `tbname`)
 * and custom save engines must keep using only their automatic identifier.
 */
export function supportsAdditionalVirtualRowIdentifier(databaseType: DatabaseType | undefined, automaticKeys: readonly string[], tableType?: string): boolean {
  if (automaticKeys.length === 0) return false;
  if (databaseType && ADDITIONAL_VIRTUAL_ROW_IDENTIFIER_UNSUPPORTED_TYPES.has(databaseType)) return false;
  if (usesSyntheticRowIdKey(databaseType, [...automaticKeys], tableType)) return false;
  return !automaticKeys.some((key) => key.toUpperCase() === DBX_ROWID_COLUMN || key === DBX_NEO4J_ELEMENT_ID_COLUMN || key === DBX_TDENGINE_TBNAME_COLUMN);
}

/**
 * Virtual columns that actually participate in the effective identifier.
 * Config left behind on synthetic/custom-locator tables is ignored rather than
 * advertised to the grid or treated as an applied overlay.
 */
export function effectiveVirtualRowIdentifierColumns(automaticKeys: readonly string[], virtualKeys: readonly string[], databaseType?: DatabaseType, tableType?: string): string[] {
  if (virtualKeys.length === 0) return [];
  if (automaticKeys.length === 0) return [...virtualKeys];
  return supportsAdditionalVirtualRowIdentifier(databaseType, automaticKeys, tableType) ? [...virtualKeys] : [];
}

/**
 * Whether the user may confirm/apply a virtual key for this table. Keyless
 * tables use the virtual key as their complete identifier; tables with an
 * automatic locator only accept it when additional predicates are supported.
 */
export function supportsVirtualRowIdentifierConfiguration(databaseType: DatabaseType | undefined, automaticKeys: readonly string[], tableType?: string): boolean {
  return automaticKeys.length === 0 || supportsAdditionalVirtualRowIdentifier(databaseType, automaticKeys, tableType);
}

/**
 * Effective row identifier used by WHERE predicates and row validation:
 * - keyless table: virtual columns are the complete identifier (existing behavior);
 * - automatic identifier + supported engine: automatic keys followed by extra virtual keys;
 * - synthetic/custom locator: automatic identifier only.
 */
export function applyVirtualRowIdentifier(automaticKeys: readonly string[], virtualKeys: readonly string[], availableColumns: readonly Pick<ColumnInfo, "name">[], databaseType?: DatabaseType, tableType?: string): string[] {
  if (virtualKeys.length === 0) return [...automaticKeys];
  if (automaticKeys.length === 0) return [...virtualKeys];
  if (!supportsAdditionalVirtualRowIdentifier(databaseType, automaticKeys, tableType)) return [...automaticKeys];
  return mergeRowIdentifierColumns(automaticKeys, virtualKeys, availableColumns);
}

/**
 * Primary-key columns for schema-level semantics that must not treat extra
 * virtual predicates as physical keys (INSERT export exclusion, read-only key
 * checks, header key badges). Keyless tables keep their virtual-only behavior.
 */
export function declaredRowIdentifierColumns(meta: { primaryKeys?: readonly string[]; automaticRowIdentifier?: readonly string[] }): string[] {
  return meta.automaticRowIdentifier?.length ? [...meta.automaticRowIdentifier] : [...(meta.primaryKeys ?? [])];
}

export interface StoredVirtualRowIdentifierState {
  /** Whether a persisted configuration exists, even if it cannot be resolved. */
  present: boolean;
  columns: string[];
  resolvable: boolean;
}

export interface VirtualRowIdentifierTargetMeta {
  primaryKeys?: readonly string[];
  automaticRowIdentifier?: readonly string[];
  virtualPrimaryKeys?: readonly string[];
  columns?: readonly Pick<ColumnInfo, "name">[];
  tableType?: string;
}

/** Read the persisted column list without validating it against a column subset. */
export function readStoredVirtualRowIdentifier(scope: VirtualRowIdentifierScope): string[] {
  const raw = safeLocalStorageGet(`${STORAGE_PREFIX}${virtualRowIdentifierScopeKey(scope)}`);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Partial<StoredVirtualRowIdentifier>;
    if (parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.columns) || !parsed.columns.every((column) => typeof column === "string")) return [];
    return [...parsed.columns];
  } catch {
    return [];
  }
}

/**
 * Inspect persisted configuration against the current metadata. A present but
 * unresolvable entry (for example a newly added column this tab has not loaded)
 * must stay distinguishable from "no configuration".
 */
export function inspectStoredVirtualRowIdentifier(scope: VirtualRowIdentifierScope, availableColumns: readonly Pick<ColumnInfo, "name">[]): StoredVirtualRowIdentifierState {
  const raw = safeLocalStorageGet(`${STORAGE_PREFIX}${virtualRowIdentifierScopeKey(scope)}`);
  if (!raw) return { present: false, columns: [], resolvable: true };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredVirtualRowIdentifier>;
    if (parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.columns) || !parsed.columns.every((column) => typeof column === "string")) {
      return { present: true, columns: [], resolvable: false };
    }
    const resolved = resolveRowIdentifierColumns(parsed.columns, availableColumns);
    if (!resolved) return { present: true, columns: [...parsed.columns], resolvable: false };
    return { present: true, columns: resolved, resolvable: true };
  } catch {
    return { present: true, columns: [], resolvable: false };
  }
}

export interface VirtualRowIdentifierLookup {
  state: StoredVirtualRowIdentifierState;
  /** A pre-canonical entry exists, but belongs to no confirmed schema yet. */
  legacyPending: boolean;
  legacyColumns: string[];
  legacyResolvable: boolean;
}

/**
 * Resolve the canonical entry plus any legacy entry that still needs explicit
 * confirmation. Legacy scopes (for example the empty-schema scope older
 * query-result tabs saved under) are never applied automatically: empty-schema
 * ownership is ambiguous across schemas with same-named tables. A canonical
 * entry or an explicit clear tombstone always wins over legacy data.
 */
export function inspectVirtualRowIdentifier(scope: VirtualRowIdentifierScope, availableColumns: readonly Pick<ColumnInfo, "name">[], legacyScopes: readonly (VirtualRowIdentifierScope | undefined)[] = [], options: { canonicalConfirmed?: boolean } = {}): VirtualRowIdentifierLookup {
  if (options.canonicalConfirmed === false) {
    const emptyState: StoredVirtualRowIdentifierState = { present: false, columns: [], resolvable: true };
    if (isVirtualRowIdentifierCleared(scope)) return { state: emptyState, legacyPending: false, legacyColumns: [], legacyResolvable: false };
    // An unresolved schema-aware relation shares its empty schema key with
    // legacy data; never promote that entry to a confirmed canonical config.
    const unresolved = inspectStoredVirtualRowIdentifier(scope, availableColumns);
    if (unresolved.present) return { state: emptyState, legacyPending: true, legacyColumns: unresolved.columns, legacyResolvable: unresolved.resolvable };
  } else {
    const current = inspectStoredVirtualRowIdentifier(scope, availableColumns);
    if (current.present || isVirtualRowIdentifierCleared(scope)) {
      return { state: current, legacyPending: false, legacyColumns: [], legacyResolvable: false };
    }
  }
  const emptyState: StoredVirtualRowIdentifierState = { present: false, columns: [], resolvable: true };
  const scopeKey = virtualRowIdentifierScopeKey(scope);
  for (const legacyScope of legacyScopes) {
    if (!legacyScope || virtualRowIdentifierScopeKey(legacyScope) === scopeKey) continue;
    const legacy = inspectStoredVirtualRowIdentifier(legacyScope, availableColumns);
    if (!legacy.present) continue;
    return { state: emptyState, legacyPending: true, legacyColumns: legacy.columns, legacyResolvable: legacy.resolvable };
  }
  return { state: emptyState, legacyPending: false, legacyColumns: [], legacyResolvable: false };
}

/**
 * Whether the stored configuration has diverged from the metadata this grid
 * rendered. An unresolvable stored configuration is stale until the grid
 * reloads its columns; otherwise saving could omit a predicate another tab
 * just added.
 */
export function isStaleVirtualRowIdentifier(scope: VirtualRowIdentifierScope, target: VirtualRowIdentifierTargetMeta, databaseType?: DatabaseType): boolean {
  if (!target.columns?.length) return false;
  const stored = inspectStoredVirtualRowIdentifier(scope, target.columns);
  if (stored.present && (!stored.resolvable || stored.columns.length === 0)) return true;
  const automatic = target.automaticRowIdentifier ?? target.primaryKeys ?? [];
  const latest = effectiveVirtualRowIdentifierColumns(automatic, stored.columns, databaseType, target.tableType);
  const current = target.virtualPrimaryKeys ?? [];
  return latest.length !== current.length || latest.some((column, index) => column !== current[index]);
}

function virtualRowIdentifierStorageKey(scope: VirtualRowIdentifierScope): string {
  return `${STORAGE_PREFIX}${virtualRowIdentifierScopeKey(scope)}`;
}

function virtualRowIdentifierClearedStorageKey(scope: VirtualRowIdentifierScope): string {
  return `${CLEARED_PREFIX}${virtualRowIdentifierScopeKey(scope)}`;
}

export function isVirtualRowIdentifierCleared(scope: VirtualRowIdentifierScope): boolean {
  return safeLocalStorageGet(virtualRowIdentifierClearedStorageKey(scope)) !== null;
}

export function snapshotStoredVirtualRowIdentifier(scope: VirtualRowIdentifierScope): string | null {
  return safeLocalStorageGet(virtualRowIdentifierStorageKey(scope));
}

export type VirtualRowIdentifierStorageSnapshot = ReadonlyMap<string, string>;

/**
 * Capture every configured virtual key synchronously. Unqualified metadata
 * requests only learn their canonical schema after columns arrive, so the raw
 * request scope cannot identify the entry that may be pruned later.
 */
export function snapshotVirtualRowIdentifierStorage(): VirtualRowIdentifierStorageSnapshot {
  const snapshot = new Map<string, string>();
  for (const key of safeLocalStorageKeys()) {
    if (!key.startsWith(STORAGE_PREFIX) || key.startsWith(CLEARED_PREFIX)) continue;
    const value = safeLocalStorageGet(key);
    if (value !== null) snapshot.set(key, value);
  }
  return snapshot;
}

export function snapshotStoredVirtualRowIdentifierFrom(snapshot: VirtualRowIdentifierStorageSnapshot, scope: VirtualRowIdentifierScope): string | null {
  return snapshot.get(virtualRowIdentifierStorageKey(scope)) ?? null;
}

export interface VirtualRowIdentifierCandidateOptions {
  /**
   * SQL Server identifier comparison depends on the database collation (default
   * collations are case-insensitive), while the stored key keeps the catalog's
   * physical spelling. Compare case-insensitively so an unresolved scope still
   * fails closed.
   */
  caseInsensitiveTableName?: boolean;
}

/**
 * Whether any confirmed canonical configuration exists for the same relation
 * under another schema. Used when a schema-aware unqualified relation cannot
 * resolve its namespace: the candidate must not be applied across schemas, but
 * editing/saving without it could silently drop confirmed extra predicates.
 */
export function hasVirtualRowIdentifierCanonicalCandidate(scope: VirtualRowIdentifierScope, options: VirtualRowIdentifierCandidateOptions = {}): boolean {
  const scopeCatalog = scope.catalog ?? "";
  const scopeSchema = scope.schema ?? "";
  const scopeTableName = options.caseInsensitiveTableName ? scope.tableName.toLowerCase() : scope.tableName;
  for (const storageKey of safeLocalStorageKeys()) {
    if (!storageKey.startsWith(STORAGE_PREFIX) || storageKey.startsWith(CLEARED_PREFIX)) continue;
    let parts: unknown;
    try {
      parts = JSON.parse(storageKey.slice(STORAGE_PREFIX.length));
    } catch {
      continue;
    }
    if (!Array.isArray(parts) || parts.length !== 5) continue;
    const [connectionId, database, catalog, schema, tableName] = parts as unknown[];
    if (connectionId !== scope.connectionId || database !== scope.database || (catalog ?? "") !== scopeCatalog) continue;
    if (typeof tableName !== "string" || (options.caseInsensitiveTableName ? tableName.toLowerCase() : tableName) !== scopeTableName) continue;
    if (typeof schema !== "string" || schema === "" || schema === scopeSchema) continue;
    const raw = safeLocalStorageGet(storageKey);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredVirtualRowIdentifier>;
      if (parsed.version === STORAGE_VERSION && Array.isArray(parsed.columns) && parsed.columns.length > 0 && parsed.columns.every((column) => typeof column === "string")) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Non-destructive read for cache hits and metadata overlays. An unresolvable
 * entry may simply belong to a newer schema another tab loaded; deleting it
 * here would drop a valid predicate before this window refreshes its columns.
 */
export function readVirtualRowIdentifier(scope: VirtualRowIdentifierScope, availableColumns: readonly Pick<ColumnInfo, "name">[]): string[] {
  if (availableColumns.length === 0) return [];
  const state = inspectStoredVirtualRowIdentifier(scope, availableColumns);
  return state.resolvable ? state.columns : [];
}

/**
 * Remove an unresolvable configuration only when the caller fetched fresh,
 * authoritative columns and the stored raw value is unchanged since the load
 * started. A concurrent tab may have saved a key for a newly added column while
 * an older metadata request was in flight; that newer entry must survive.
 *
 * An empty column list is never authoritative (a failed/empty metadata response
 * cannot prove the configured column was dropped), so it must not prune.
 */
export function pruneUnresolvableVirtualRowIdentifier(scope: VirtualRowIdentifierScope, availableColumns: readonly Pick<ColumnInfo, "name">[], expectedSnapshot: string | null): boolean {
  if (availableColumns.length === 0) return false;
  const storageKey = virtualRowIdentifierStorageKey(scope);
  const raw = safeLocalStorageGet(storageKey);
  if (raw === null || raw !== expectedSnapshot) return false;
  const state = inspectStoredVirtualRowIdentifier(scope, availableColumns);
  if (!state.present || state.resolvable) return false;
  safeLocalStorageRemove(storageKey);
  return true;
}

/**
 * Authoritative loader for callers that explicitly confirm a latest schema;
 * removes invalid entries and canonicalizes casing. Cache/overlay paths must
 * use readVirtualRowIdentifier() instead.
 */
export function loadVirtualRowIdentifier(scope: VirtualRowIdentifierScope, availableColumns: readonly Pick<ColumnInfo, "name">[]): string[] {
  if (availableColumns.length === 0) return [];
  const storageKey = virtualRowIdentifierStorageKey(scope);
  const raw = safeLocalStorageGet(storageKey);
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw) as Partial<StoredVirtualRowIdentifier>;
    if (parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.columns) || !parsed.columns.every((column) => typeof column === "string")) {
      safeLocalStorageRemove(storageKey);
      return [];
    }
    const columns = resolveRowIdentifierColumns(parsed.columns, availableColumns);
    if (!columns) {
      safeLocalStorageRemove(storageKey);
      return [];
    }
    if (columns.some((column, index) => column !== parsed.columns![index])) {
      safeLocalStorageSet(storageKey, JSON.stringify({ version: STORAGE_VERSION, columns } satisfies StoredVirtualRowIdentifier));
    }
    return columns;
  } catch {
    safeLocalStorageRemove(storageKey);
    return [];
  }
}

export function saveVirtualRowIdentifier(scope: VirtualRowIdentifierScope, selectedColumns: readonly string[], availableColumns: readonly Pick<ColumnInfo, "name">[]): boolean {
  const columns = resolveRowIdentifierColumns(selectedColumns, availableColumns);
  if (!columns) return false;
  if (!safeLocalStorageSet(virtualRowIdentifierStorageKey(scope), JSON.stringify({ version: STORAGE_VERSION, columns } satisfies StoredVirtualRowIdentifier))) return false;
  safeLocalStorageRemove(virtualRowIdentifierClearedStorageKey(scope));
  return true;
}

export function removeVirtualRowIdentifier(scope: VirtualRowIdentifierScope): void {
  safeLocalStorageRemove(virtualRowIdentifierStorageKey(scope));
}

/**
 * Explicit user clear. Keep ambiguous legacy entries untouched (another schema
 * may own them) and record a tombstone on the canonical scope so the legacy
 * entry cannot resurrect this table's configuration later.
 */
export function markVirtualRowIdentifierCleared(scope: VirtualRowIdentifierScope): boolean {
  removeVirtualRowIdentifier(scope);
  return safeLocalStorageSet(virtualRowIdentifierClearedStorageKey(scope), "1");
}
