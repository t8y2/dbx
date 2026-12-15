import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { metadataSchemaForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import type { ColumnInfo, DatabaseType } from "@/types/database";
import { DBX_NEO4J_ELEMENT_ID_COLUMN, DBX_ROWID_COLUMN, DBX_TDENGINE_TBNAME_COLUMN, usesSyntheticRowIdKey } from "@/lib/table/tableEditing";

const STORAGE_PREFIX = "dbx-table-virtual-row-identifier:";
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
 * Table data tabs load the key with the schema they send to the metadata
 * request, which for database-only engines such as MySQL is the database name
 * rather than the tab's empty schema. Saving and clearing must use that scope.
 */
export function tableDataVirtualRowIdentifierScope(connection: JdbcDialectConnection | undefined, scope: VirtualRowIdentifierScope): VirtualRowIdentifierScope {
  return { ...scope, schema: metadataSchemaForConnection(connection, scope.database, scope.schema) };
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

export function snapshotStoredVirtualRowIdentifier(scope: VirtualRowIdentifierScope): string | null {
  return safeLocalStorageGet(virtualRowIdentifierStorageKey(scope));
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
  return safeLocalStorageSet(virtualRowIdentifierStorageKey(scope), JSON.stringify({ version: STORAGE_VERSION, columns } satisfies StoredVirtualRowIdentifier));
}

export function removeVirtualRowIdentifier(scope: VirtualRowIdentifierScope): void {
  safeLocalStorageRemove(virtualRowIdentifierStorageKey(scope));
}
