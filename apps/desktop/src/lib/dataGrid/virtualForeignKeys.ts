import type { DatabaseConnectionInfo, DatabaseType, ForeignKeyInfo } from "@/types/database";
import { VIRTUAL_FK_DEFAULT_MAX_UNBOUND_EXPANSION, isValidVirtualForeignKeyPattern, isVirtualForeignKeyPattern, matchVirtualForeignKeyPattern, resolveVirtualForeignKeyPatternTargets } from "@/lib/dataGrid/virtualForeignKeyPatterns";

export const VIRTUAL_FOREIGN_KEY_BUNDLE_VERSION = 1 as const;
export const VIRTUAL_FOREIGN_KEY_NAME_PREFIX = "dbx_vfk:";
export const VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH = 200;

export type VirtualForeignKeyIdentifierCaseInfo = Pick<DatabaseConnectionInfo, "unquotedIdentifierCase" | "quotedIdentifierCase" | "serverCollation">;

export interface VirtualForeignKeyIdentifierMatchOptions {
  databaseType?: DatabaseType | string;
  databaseInfo?: VirtualForeignKeyIdentifierCaseInfo;
}

export interface VirtualForeignKeyEndpoint {
  database?: string;
  schema?: string;
  table: string;
  /** Ordered column names (length >= 1; single-column or composite). */
  columns: string[];
}

export interface VirtualForeignKeyRule {
  id: string;
  connectionId: string;
  source: VirtualForeignKeyEndpoint;
  target: VirtualForeignKeyEndpoint;
  bidirectional: boolean;
  note?: string;
}

export interface PortableVirtualForeignKeyRule {
  source: VirtualForeignKeyEndpoint;
  target: VirtualForeignKeyEndpoint;
  bidirectional?: boolean;
  note?: string;
}

export interface PortableVirtualForeignKeyBundle {
  version: typeof VIRTUAL_FOREIGN_KEY_BUNDLE_VERSION;
  rules: PortableVirtualForeignKeyRule[];
}

export interface VirtualForeignKeyTableContext extends VirtualForeignKeyIdentifierMatchOptions {
  connectionId: string;
  database?: string;
  schema?: string;
  tableName: string;
  databaseTreeHierarchy: boolean;
}

export interface MergeVirtualForeignKeyResult {
  rules: VirtualForeignKeyRule[];
  added: number;
  upgraded: number;
}

export interface ParsePortableVirtualForeignKeyBundleResult {
  rules: PortableVirtualForeignKeyRule[];
  error?: string;
}

const ALLOWED_ENDPOINT_KEYS = new Set(["database", "schema", "table", "columns"]);
const ALLOWED_PORTABLE_RULE_KEYS = new Set(["source", "target", "bidirectional", "note"]);

/**
 * Databases whose default identifier resolution is case-insensitive unless the
 * live connection metadata reports mixed-case quoted identifiers or a
 * case-sensitive / binary collation. All other SQL databases (PostgreSQL,
 * Oracle, H2, DB2, Snowflake, ClickHouse, Dameng, GaussDB, OpenGauss, etc.)
 * allow quoted identifiers that differ only by case, so exact casing must be
 * preserved.
 */
const CASE_INSENSITIVE_IDENTIFIER_DATABASES = new Set<string>(["mysql", "mariadb", "tidb", "oceanbase", "polardb-mysql", "doris", "starrocks", "sqlite", "sqlserver", "duckdb", "access"]);

const CASE_SENSITIVE_COLLATION_PATTERN = /(?:^|_)(?:CS|BIN)(?:_|$)/i;

export function isVirtualForeignKeyIdentifierCaseSensitive(options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  if (!options?.databaseType && !options?.databaseInfo) return true;
  if (options.databaseInfo?.quotedIdentifierCase === "mixed" || options.databaseInfo?.unquotedIdentifierCase === "mixed") {
    return true;
  }
  if (options.databaseInfo?.serverCollation && CASE_SENSITIVE_COLLATION_PATTERN.test(options.databaseInfo.serverCollation)) {
    return true;
  }
  const dbType = options.databaseType?.trim().toLowerCase();
  if (dbType && CASE_INSENSITIVE_IDENTIFIER_DATABASES.has(dbType)) {
    return false;
  }
  return true;
}

export function virtualForeignKeyIdentifierKey(value: string | undefined, options?: VirtualForeignKeyIdentifierMatchOptions): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "";
  return isVirtualForeignKeyIdentifierCaseSensitive(options) ? trimmed : trimmed.toLowerCase();
}

function trimOptional(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function virtualForeignKeyEndpointHasDuplicateColumns(endpoint: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  const seen = new Set<string>();
  for (const col of endpoint.columns) {
    const key = virtualForeignKeyIdentifierKey(col, options);
    if (!key || seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function normalizeVirtualForeignKeyEndpoint(value: unknown): VirtualForeignKeyEndpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const table = trimOptional(record.table);
  if (!table || !isValidVirtualForeignKeyPattern(table) || !Array.isArray(record.columns) || record.columns.length === 0) return null;

  const columns: string[] = [];
  for (const item of record.columns) {
    const trimmed = trimOptional(item);
    if (!trimmed) return null;
    columns.push(trimmed);
  }

  const database = trimOptional(record.database);
  if (database && !isValidVirtualForeignKeyPattern(database)) return null;
  const schema = trimOptional(record.schema);
  if (schema && !isValidVirtualForeignKeyPattern(schema)) return null;
  return {
    ...(database ? { database } : {}),
    ...(schema ? { schema } : {}),
    table,
    columns,
  };
}

function virtualForeignKeyTableKey(endpoint: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): string {
  return [virtualForeignKeyIdentifierKey(endpoint.database, options), virtualForeignKeyIdentifierKey(endpoint.schema, options), virtualForeignKeyIdentifierKey(endpoint.table, options)].join("\u0000");
}

export function virtualForeignKeyEndpointKey(endpoint: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): string {
  const cols = endpoint.columns.map((col) => virtualForeignKeyIdentifierKey(col, options)).join("\u0001");
  return [virtualForeignKeyIdentifierKey(endpoint.database, options), virtualForeignKeyIdentifierKey(endpoint.schema, options), virtualForeignKeyIdentifierKey(endpoint.table, options), cols].join("\u0000");
}

export function virtualForeignKeyEndpointsEqual(left: VirtualForeignKeyEndpoint, right: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  return virtualForeignKeyEndpointKey(left, options) === virtualForeignKeyEndpointKey(right, options);
}

export function virtualForeignKeyRuleIsSelfReference(source: VirtualForeignKeyEndpoint, target: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  if (virtualForeignKeyTableKey(source, options) !== virtualForeignKeyTableKey(target, options)) return false;
  if (source.columns.length === 0 || source.columns.length !== target.columns.length) return false;
  return source.columns.every((col, index) => virtualForeignKeyIdentifierKey(col, options) === virtualForeignKeyIdentifierKey(target.columns[index], options));
}

function virtualForeignKeyPairSignature(source: VirtualForeignKeyEndpoint, target: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): string {
  const pairs = source.columns.map((col, index) => `${virtualForeignKeyIdentifierKey(col, options)}\u0000${virtualForeignKeyIdentifierKey(target.columns[index], options)}`).sort();
  return [virtualForeignKeyTableKey(source, options), virtualForeignKeyTableKey(target, options), ...pairs].join("\u0001");
}

export function virtualForeignKeyRulesSameDirection(leftSource: VirtualForeignKeyEndpoint, leftTarget: VirtualForeignKeyEndpoint, rightSource: VirtualForeignKeyEndpoint, rightTarget: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  return virtualForeignKeyPairSignature(leftSource, leftTarget, options) === virtualForeignKeyPairSignature(rightSource, rightTarget, options);
}

export function virtualForeignKeyRulesReversed(leftSource: VirtualForeignKeyEndpoint, leftTarget: VirtualForeignKeyEndpoint, rightSource: VirtualForeignKeyEndpoint, rightTarget: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  return virtualForeignKeyPairSignature(leftSource, leftTarget, options) === virtualForeignKeyPairSignature(rightTarget, rightSource, options);
}

export function formatVirtualForeignKeyEndpoint(endpoint: VirtualForeignKeyEndpoint): string {
  const scope = [endpoint.database, endpoint.schema].filter((part): part is string => !!part?.trim()).join(".");
  const colLabel = endpoint.columns.length > 1 ? `(${endpoint.columns.join(", ")})` : (endpoint.columns[0] ?? "");
  const base = `${endpoint.table}.${colLabel}`;
  return scope ? `${scope}.${base}` : base;
}

function slugifyVirtualForeignKeyIdSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function createVirtualForeignKeyRuleId(connectionId: string, source: VirtualForeignKeyEndpoint, target: VirtualForeignKeyEndpoint): string {
  // Always hash exact-cased endpoints so quoted identifiers differing only by
  // case (e.g. PostgreSQL `"CustomerID"` vs `"customerid"`) keep distinct IDs.
  const raw = `${connectionId.trim()}::${virtualForeignKeyEndpointKey(source)}=>${virtualForeignKeyEndpointKey(target)}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  const sourceTableSlug = slugifyVirtualForeignKeyIdSegment(source.table);
  const sourceColsSlug = source.columns.map(slugifyVirtualForeignKeyIdSegment).join("_");
  const targetTableSlug = slugifyVirtualForeignKeyIdSegment(target.table);
  const targetColsSlug = target.columns.map(slugifyVirtualForeignKeyIdSegment).join("_");
  return `vfk_${hex}_${sourceTableSlug}_${sourceColsSlug}_${targetTableSlug}_${targetColsSlug}`.slice(0, 96);
}

function isValidVirtualForeignKeyEndpointPair(source: VirtualForeignKeyEndpoint, target: VirtualForeignKeyEndpoint, options?: VirtualForeignKeyIdentifierMatchOptions): boolean {
  if (source.columns.length === 0 || source.columns.length !== target.columns.length) return false;
  if (virtualForeignKeyEndpointHasDuplicateColumns(source, options) || virtualForeignKeyEndpointHasDuplicateColumns(target, options)) return false;
  if (virtualForeignKeyRuleIsSelfReference(source, target, options)) return false;
  return true;
}

export function normalizeVirtualForeignKeyRule(value: unknown, options?: VirtualForeignKeyIdentifierMatchOptions): VirtualForeignKeyRule | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const connectionId = trimOptional(record.connectionId);
  if (!connectionId) return null;
  const source = normalizeVirtualForeignKeyEndpoint(record.source);
  const target = normalizeVirtualForeignKeyEndpoint(record.target);
  if (!source || !target || !isValidVirtualForeignKeyEndpointPair(source, target, options)) return null;
  const id = trimOptional(record.id) ?? createVirtualForeignKeyRuleId(connectionId, source, target);
  const bidirectional = record.bidirectional === true;
  const noteRaw = trimOptional(record.note);
  const note = noteRaw ? noteRaw.slice(0, VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH) : undefined;
  return {
    id,
    connectionId,
    source,
    target,
    bidirectional,
    ...(note ? { note } : {}),
  };
}

export function normalizeVirtualForeignKeyRules(value: unknown, options?: VirtualForeignKeyIdentifierMatchOptions): VirtualForeignKeyRule[] {
  if (!Array.isArray(value)) return [];
  const result: VirtualForeignKeyRule[] = [];
  for (const item of value) {
    const normalized = normalizeVirtualForeignKeyRule(item, options);
    if (!normalized) continue;
    const matchIndex = result.findIndex(
      (existing) =>
        existing.connectionId === normalized.connectionId && (virtualForeignKeyRulesSameDirection(existing.source, existing.target, normalized.source, normalized.target, options) || virtualForeignKeyRulesReversed(existing.source, existing.target, normalized.source, normalized.target, options)),
    );
    if (matchIndex < 0) {
      result.push(normalized);
      continue;
    }
    const existing = result[matchIndex]!;
    const reversed = virtualForeignKeyRulesReversed(existing.source, existing.target, normalized.source, normalized.target, options);
    result[matchIndex] = {
      ...existing,
      bidirectional: existing.bidirectional || normalized.bidirectional || reversed,
      note: existing.note || normalized.note,
    };
  }
  return result;
}

export function upsertVirtualForeignKeyRule(existing: readonly VirtualForeignKeyRule[], candidate: Omit<VirtualForeignKeyRule, "id"> & { id?: string }, options?: VirtualForeignKeyIdentifierMatchOptions): VirtualForeignKeyRule[] {
  const normalized = normalizeVirtualForeignKeyRule(
    {
      ...candidate,
      id: candidate.id || createVirtualForeignKeyRuleId(candidate.connectionId, candidate.source, candidate.target),
    },
    options,
  );
  if (!normalized) return [...existing];
  const next = [...existing];
  const index = next.findIndex(
    (item) =>
      item.id === normalized.id ||
      (item.connectionId === normalized.connectionId && (virtualForeignKeyRulesSameDirection(item.source, item.target, normalized.source, normalized.target, options) || virtualForeignKeyRulesReversed(item.source, item.target, normalized.source, normalized.target, options))),
  );
  if (index < 0) {
    next.push(normalized);
    return next;
  }
  const previous = next[index]!;
  const reversed = virtualForeignKeyRulesReversed(previous.source, previous.target, normalized.source, normalized.target, options);
  next[index] = {
    ...previous,
    bidirectional: reversed ? true : normalized.bidirectional,
    note: normalized.note ?? previous.note,
  };
  return next;
}

export function mergeVirtualForeignKeyRules(existing: readonly VirtualForeignKeyRule[], connectionId: string, incoming: readonly PortableVirtualForeignKeyRule[], options?: VirtualForeignKeyIdentifierMatchOptions): MergeVirtualForeignKeyResult {
  const trimmedConnectionId = connectionId.trim();
  if (!trimmedConnectionId) return { rules: [...existing], added: 0, upgraded: 0 };

  const next = [...existing];
  let added = 0;
  let upgraded = 0;

  for (const item of incoming) {
    const source = normalizeVirtualForeignKeyEndpoint(item.source);
    const target = normalizeVirtualForeignKeyEndpoint(item.target);
    if (!source || !target || !isValidVirtualForeignKeyEndpointPair(source, target, options)) continue;
    const bidirectional = item.bidirectional === true;
    const note = trimOptional(item.note)?.slice(0, VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH);

    const matchIndex = next.findIndex((rule) => rule.connectionId === trimmedConnectionId && (virtualForeignKeyRulesSameDirection(rule.source, rule.target, source, target, options) || virtualForeignKeyRulesReversed(rule.source, rule.target, source, target, options)));

    if (matchIndex < 0) {
      next.push({
        id: createVirtualForeignKeyRuleId(trimmedConnectionId, source, target),
        connectionId: trimmedConnectionId,
        source,
        target,
        bidirectional,
        ...(note ? { note } : {}),
      });
      added += 1;
      continue;
    }

    const current = next[matchIndex]!;
    const reversed = virtualForeignKeyRulesReversed(current.source, current.target, source, target, options);
    const nextBidirectional = current.bidirectional || bidirectional || reversed;
    const nextNote = current.note || note;
    if (nextBidirectional !== current.bidirectional || nextNote !== current.note) {
      if (nextBidirectional && !current.bidirectional) upgraded += 1;
      next[matchIndex] = {
        ...current,
        bidirectional: nextBidirectional,
        ...(nextNote ? { note: nextNote } : {}),
      };
    }
  }

  return { rules: next, added, upgraded };
}

function parsePortableEndpointStrict(raw: unknown, label: string): { endpoint?: VirtualForeignKeyEndpoint; error?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `${label} must be an object` };
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_ENDPOINT_KEYS.has(key)) return { error: `${label} has unsupported field "${key}"` };
    if (key === "columns") {
      if (!Array.isArray(record[key]) || record[key].length === 0 || record[key].some((entry) => typeof entry !== "string" || !entry.trim())) {
        return { error: `${label}.columns must be a non-empty array of strings` };
      }
      continue;
    }
    if (record[key] !== undefined && record[key] !== null && typeof record[key] !== "string") {
      return { error: `${label}.${key} must be a string` };
    }
  }
  const tableRaw = trimOptional(record.table);
  if (tableRaw && !isValidVirtualForeignKeyPattern(tableRaw)) {
    return { error: `${label}.table has an invalid shard pattern` };
  }
  const databaseRaw = trimOptional(record.database);
  if (databaseRaw && !isValidVirtualForeignKeyPattern(databaseRaw)) {
    return { error: `${label}.database has an invalid shard pattern` };
  }
  const schemaRaw = trimOptional(record.schema);
  if (schemaRaw && !isValidVirtualForeignKeyPattern(schemaRaw)) {
    return { error: `${label}.schema has an invalid shard pattern` };
  }
  const endpoint = normalizeVirtualForeignKeyEndpoint(record);
  if (!endpoint) return { error: `${label} requires non-empty table and columns` };
  return { endpoint };
}

export function parsePortableVirtualForeignKeyBundle(rawText: string, options?: VirtualForeignKeyIdentifierMatchOptions): ParsePortableVirtualForeignKeyBundleResult {
  const trimmed = rawText.trim();
  if (!trimmed) return { rules: [], error: "JSON input is empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { rules: [], error: error instanceof Error ? error.message : String(error) };
  }

  let rawRules: unknown;
  if (Array.isArray(parsed)) {
    rawRules = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== undefined && obj.version !== VIRTUAL_FOREIGN_KEY_BUNDLE_VERSION) {
      return { rules: [], error: `Unsupported version: ${String(obj.version)}` };
    }
    rawRules = obj.rules;
  }
  if (!Array.isArray(rawRules)) {
    return { rules: [], error: 'Expected a JSON array or an object with a "rules" array' };
  }

  const rules: PortableVirtualForeignKeyRule[] = [];
  for (let index = 0; index < rawRules.length; index += 1) {
    const entry = rawRules[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { rules: [], error: `Rule #${index + 1} must be an object` };
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_PORTABLE_RULE_KEYS.has(key)) {
        return { rules: [], error: `Rule #${index + 1} has unsupported field "${key}"` };
      }
    }
    const sourceResult = parsePortableEndpointStrict(record.source, `Rule #${index + 1}.source`);
    if (sourceResult.error || !sourceResult.endpoint) return { rules: [], error: sourceResult.error };
    const targetResult = parsePortableEndpointStrict(record.target, `Rule #${index + 1}.target`);
    if (targetResult.error || !targetResult.endpoint) return { rules: [], error: targetResult.error };
    if (sourceResult.endpoint.columns.length !== targetResult.endpoint.columns.length) {
      return { rules: [], error: `Rule #${index + 1} must have the same number of source and target columns` };
    }
    if (virtualForeignKeyEndpointHasDuplicateColumns(sourceResult.endpoint, options)) {
      return { rules: [], error: `Rule #${index + 1}.source contains duplicate columns` };
    }
    if (virtualForeignKeyEndpointHasDuplicateColumns(targetResult.endpoint, options)) {
      return { rules: [], error: `Rule #${index + 1}.target contains duplicate columns` };
    }
    if (virtualForeignKeyRuleIsSelfReference(sourceResult.endpoint, targetResult.endpoint, options)) {
      return { rules: [], error: `Rule #${index + 1} references the same column on both ends` };
    }
    if (record.bidirectional !== undefined && typeof record.bidirectional !== "boolean") {
      return { rules: [], error: `Rule #${index + 1}.bidirectional must be a boolean` };
    }
    if (record.note !== undefined && record.note !== null && typeof record.note !== "string") {
      return { rules: [], error: `Rule #${index + 1}.note must be a string` };
    }
    const note = trimOptional(record.note)?.slice(0, VIRTUAL_FOREIGN_KEY_MAX_NOTE_LENGTH);
    rules.push({
      source: sourceResult.endpoint,
      target: targetResult.endpoint,
      bidirectional: record.bidirectional === true,
      ...(note ? { note } : {}),
    });
  }

  return { rules };
}

function cloneEndpointForExport(endpoint: VirtualForeignKeyEndpoint): VirtualForeignKeyEndpoint {
  return {
    ...(endpoint.database ? { database: endpoint.database } : {}),
    ...(endpoint.schema ? { schema: endpoint.schema } : {}),
    table: endpoint.table,
    columns: [...endpoint.columns],
  };
}

export function exportPortableVirtualForeignKeyBundle(rules: readonly VirtualForeignKeyRule[]): string {
  const bundle: PortableVirtualForeignKeyBundle = {
    version: VIRTUAL_FOREIGN_KEY_BUNDLE_VERSION,
    rules: rules.map((rule) => ({
      source: cloneEndpointForExport(rule.source),
      target: cloneEndpointForExport(rule.target),
      bidirectional: rule.bidirectional,
      ...(rule.note ? { note: rule.note } : {}),
    })),
  };
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

export function isVirtualForeignKeyName(name: string | undefined | null): boolean {
  return typeof name === "string" && name.startsWith(VIRTUAL_FOREIGN_KEY_NAME_PREFIX);
}

export function virtualForeignKeyRuleIdFromName(name: string | undefined | null): string | null {
  if (!isVirtualForeignKeyName(name)) return null;
  const body = name!.slice(VIRTUAL_FOREIGN_KEY_NAME_PREFIX.length);
  const sep = body.lastIndexOf(":");
  return sep > 0 ? body.slice(0, sep) : body;
}

interface EndpointTableMatch {
  databaseCaptures: string[];
  schemaCaptures: string[];
  scopeCaptures: string[];
  tableCaptures: string[];
}

function matchEndpointToTable(endpoint: VirtualForeignKeyEndpoint, context: VirtualForeignKeyTableContext): EndpointTableMatch | null {
  const caseSensitive = isVirtualForeignKeyIdentifierCaseSensitive(context);
  const tableMatch = matchVirtualForeignKeyPattern(endpoint.table, context.tableName, caseSensitive);
  if (!tableMatch) return null;

  if (context.databaseTreeHierarchy) {
    const endpointScope = (endpoint.database || endpoint.schema || "").trim();
    const currentScope = (context.database || context.schema || "").trim();
    let scopeCaptures: string[] = [];
    if (endpointScope && currentScope) {
      const scopeMatch = matchVirtualForeignKeyPattern(endpointScope, currentScope, caseSensitive);
      if (!scopeMatch) return null;
      scopeCaptures = scopeMatch.captures;
    }
    return {
      databaseCaptures: scopeCaptures,
      schemaCaptures: [],
      scopeCaptures,
      tableCaptures: tableMatch.captures,
    };
  }

  let databaseCaptures: string[] = [];
  const endpointDatabase = (endpoint.database || "").trim();
  const currentDatabase = (context.database || "").trim();
  if (endpointDatabase && currentDatabase) {
    const dbMatch = matchVirtualForeignKeyPattern(endpointDatabase, currentDatabase, caseSensitive);
    if (!dbMatch) return null;
    databaseCaptures = dbMatch.captures;
  }

  let schemaCaptures: string[] = [];
  const endpointSchema = (endpoint.schema || "").trim();
  const currentSchema = (context.schema || "").trim();
  if (endpointSchema && currentSchema) {
    const schemaMatch = matchVirtualForeignKeyPattern(endpointSchema, currentSchema, caseSensitive);
    if (!schemaMatch) return null;
    schemaCaptures = schemaMatch.captures;
  }

  return {
    databaseCaptures,
    schemaCaptures,
    scopeCaptures: schemaCaptures.length > 0 ? schemaCaptures : databaseCaptures,
    tableCaptures: tableMatch.captures,
  };
}

function endpointMatchesTable(endpoint: VirtualForeignKeyEndpoint, context: VirtualForeignKeyTableContext): boolean {
  return matchEndpointToTable(endpoint, context) !== null;
}

function resolveTargetRefSchemas(endpoint: VirtualForeignKeyEndpoint, match: EndpointTableMatch, context: VirtualForeignKeyTableContext): Array<string | null> {
  const caseSensitive = isVirtualForeignKeyIdentifierCaseSensitive(context);
  if (context.databaseTreeHierarchy) {
    const rawScope = (endpoint.database || endpoint.schema || "").trim();
    if (!rawScope) return [null];
    if (!isVirtualForeignKeyPattern(rawScope)) return [rawScope];
    return resolveVirtualForeignKeyPatternTargets(rawScope, match.scopeCaptures, { caseSensitive });
  }

  const rawDatabase = (endpoint.database || "").trim();
  if (rawDatabase && isVirtualForeignKeyPattern(rawDatabase)) {
    const resolvedDbs = resolveVirtualForeignKeyPatternTargets(rawDatabase, match.databaseCaptures, { caseSensitive });
    if (resolvedDbs.length === 0) return [];
  }

  const rawSchema = (endpoint.schema || "").trim();
  if (!rawSchema) return [null];
  if (!isVirtualForeignKeyPattern(rawSchema)) return [rawSchema];
  return resolveVirtualForeignKeyPatternTargets(rawSchema, match.schemaCaptures, { caseSensitive });
}

export function virtualForeignKeysForTable(rules: readonly VirtualForeignKeyRule[], context: VirtualForeignKeyTableContext): ForeignKeyInfo[] {
  if (!context.connectionId || !context.tableName) return [];
  const projected: ForeignKeyInfo[] = [];
  const seen = new Set<string>();
  const caseSensitive = isVirtualForeignKeyIdentifierCaseSensitive(context);
  const currentScopeKey = virtualForeignKeyIdentifierKey(context.databaseTreeHierarchy ? context.database || context.schema : context.schema, context);
  const currentTableKey = virtualForeignKeyIdentifierKey(context.tableName, context);

  const pushEdge = (rule: VirtualForeignKeyRule, direction: "fwd" | "rev", from: VirtualForeignKeyEndpoint, to: VirtualForeignKeyEndpoint) => {
    const match = matchEndpointToTable(from, context);
    if (!match) return;
    if (from.columns.length === 0 || from.columns.length !== to.columns.length) return;

    const refSchemas = resolveTargetRefSchemas(to, match, context);
    if (refSchemas.length === 0) return;

    const refTables = resolveVirtualForeignKeyPatternTargets(to.table, match.tableCaptures, { caseSensitive });
    if (refTables.length === 0) return;

    const totalTargets = refSchemas.length * refTables.length;
    if (totalTargets > VIRTUAL_FK_DEFAULT_MAX_UNBOUND_EXPANSION) return;

    const pairKeys = from.columns.map((fromCol, index) => `${virtualForeignKeyIdentifierKey(fromCol, context)}\u0000${virtualForeignKeyIdentifierKey(to.columns[index], context)}`).sort();
    const sameColumns = from.columns.every((fromCol, index) => virtualForeignKeyIdentifierKey(fromCol, context) === virtualForeignKeyIdentifierKey(to.columns[index], context));

    let targetIndex = 0;
    for (const refSchema of refSchemas) {
      for (const refTable of refTables) {
        const refSchemaKey = virtualForeignKeyIdentifierKey(refSchema ?? "", context);
        const refTableKey = virtualForeignKeyIdentifierKey(refTable, context);
        if (sameColumns && refTableKey === currentTableKey && (!refSchemaKey || !currentScopeKey || refSchemaKey === currentScopeKey)) {
          continue;
        }
        const dedupeKey = [refSchemaKey, refTableKey, ...pairKeys].join("\u0001");
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const name = totalTargets > 1 ? `${VIRTUAL_FOREIGN_KEY_NAME_PREFIX}${rule.id}:${direction}#${targetIndex}` : `${VIRTUAL_FOREIGN_KEY_NAME_PREFIX}${rule.id}:${direction}`;
        targetIndex += 1;
        for (let index = 0; index < from.columns.length; index += 1) {
          projected.push({
            name,
            column: from.columns[index]!,
            ref_schema: refSchema,
            ref_table: refTable,
            ref_column: to.columns[index]!,
          });
        }
      }
    }
  };

  for (const rule of rules) {
    if (rule.connectionId !== context.connectionId) continue;
    pushEdge(rule, "fwd", rule.source, rule.target);
    if (rule.bidirectional) {
      pushEdge(rule, "rev", rule.target, rule.source);
    }
  }

  return projected;
}

export function virtualForeignKeysForConnection(rules: readonly VirtualForeignKeyRule[], connectionId: string): VirtualForeignKeyRule[] {
  if (!connectionId) return [];
  return rules.filter((rule) => rule.connectionId === connectionId);
}

export function virtualForeignKeysTouchingTable(rules: readonly VirtualForeignKeyRule[], context: VirtualForeignKeyTableContext): VirtualForeignKeyRule[] {
  if (!context.connectionId || !context.tableName) return [];
  return rules.filter((rule) => rule.connectionId === context.connectionId && (endpointMatchesTable(rule.source, context) || endpointMatchesTable(rule.target, context)));
}
