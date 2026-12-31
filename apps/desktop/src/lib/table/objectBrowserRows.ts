import type { DatabaseType, MongoCollectionKind, ObjectBrowserFilter, ObjectInfo, TreeNode, TreeNodeType, TriggerInfo } from "@/types/database";
export type { ObjectBrowserFilter } from "@/types/database";
import { pinnedTreeNodeIdentityMatches, type PinnedTreeNodeIdentity } from "@/lib/app/pinnedItems";
import { toMongoCollectionKind } from "@/lib/sidebar/mongoCollectionMutation";
import { buildGroupedObjectTreeNodes, buildSimpleObjectTreeNodes, buildTableTreeNodes, compareDatabaseObjectNames, normalizeDatabaseObjectName } from "@/lib/table/tableTree";
import { parseSlashDelimitedRegexQuery } from "@/lib/common/searchPattern";
import { preservesExactSequenceIdentifier, preservesExactTableIdentifier } from "@/lib/database/databaseObjectCapabilities";
import { exactOracleTriggerMetadata, exactOracleTriggerObjectMetadata, oracleTriggerIdentityKey } from "@/lib/database/oracleTriggerIdentity";

export type ObjectBrowserRow = {
  id: string;
  name: string;
  displayName: string;
  /**
   * Which side of the server identifier carries whitespace. `displayName` is the
   * trimmed text used for search, sorting and copying, so a padded name such as
   * `` ` orders` `` would otherwise be indistinguishable from `orders` in the
   * object list even though they are different tables (#14905). The name column
   * renders these flags as visible markers.
   */
  nameSpaces?: ObjectBrowserNameSpaces;
  schema?: string;
  /** Server identifiers retained separately from normalized display names. */
  postgresSequenceIdentity?: { name: string; schema?: string };
  type: "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "PROCEDURE" | "FUNCTION" | "TRIGGER" | "EVENT" | "SEQUENCE" | "INDEX" | "PACKAGE" | "PACKAGE_BODY" | "TYPE" | "TYPE_BODY";
  parentSchema?: string;
  parentName?: string;
  collectionKind?: MongoCollectionKind;
  valid?: boolean | null;
  trigger?: TriggerInfo | null;
  signature?: string | null;
  comment?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  partitionParentId?: string;
  partitionCount?: number;
  partitionParentSchema?: string;
  partitionParentName?: string;
  estimatedRows?: number | null;
  totalBytes?: number | null;
  /** MySQL storage engine reported by `information_schema.TABLES`. */
  engine?: string | null;
  /** MySQL AUTO_INCREMENT as returned by the server: a string, since BIGINT UNSIGNED values exceed 2^53. */
  autoIncrement?: string | null;
  characterSet?: string | null;
  collation?: string | null;
  /** PostgreSQL foreign table (`relkind = 'f'`). Kept apart from `type` because
   * `normalizeObjectBrowserType` folds every unknown kind into "TABLE", and a
   * foreign table must be dropped with `DROP FOREIGN TABLE` (#14717). */
  foreignTable?: boolean;
};

/**
 * Whitespace kept around a preserved server identifier. Only MySQL-family
 * quoted names can carry it; `orders` and ` orders` are separate tables, so the
 * list must show which one a row addresses before the user opens a menu.
 */
export interface ObjectBrowserNameSpaces {
  leading: boolean;
  trailing: boolean;
}

export function objectBrowserNameSpaces(name: string): ObjectBrowserNameSpaces | undefined {
  const leading = name !== name.trimStart();
  const trailing = name !== name.trimEnd();
  return leading || trailing ? { leading, trailing } : undefined;
}

/** Hover text that keeps whitespace visible: the exact identifier in backticks. */
export function objectBrowserNameTooltip(row: Pick<ObjectBrowserRow, "name" | "displayName" | "nameSpaces">): string {
  return row.nameSpaces ? `\`${row.name}\`` : row.displayName;
}

/** True when the backend-reported object type is a PostgreSQL foreign table. */
export function isForeignTableObjectType(objectType: string | null | undefined): boolean {
  if (!objectType) return false;
  return objectType.toUpperCase().replace(/[\s-]+/g, "_") === "FOREIGN_TABLE";
}

export type ObjectBrowserSortKey = "name" | "type" | "estimatedRows" | "totalBytes" | "engine" | "autoIncrement" | "characterSet" | "collation" | "created_at" | "updated_at" | "comment";
export type ObjectBrowserSortDirection = "asc" | "desc";
export type ObjectBrowserFilterCounts = Record<ObjectBrowserFilter, number>;

export type ObjectBrowserPinnedTreeNodeContext = {
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
  sidebarParentId?: string;
};

export function objectBrowserRowTreeNodeType(type: ObjectBrowserRow["type"]): TreeNodeType {
  if (type === "TABLE") return "table";
  if (type === "VIEW") return "view";
  if (type === "MATERIALIZED_VIEW") return "materialized_view";
  if (type === "PROCEDURE") return "procedure";
  if (type === "FUNCTION") return "function";
  if (type === "TRIGGER") return "trigger";
  if (type === "EVENT") return "event";
  if (type === "SEQUENCE") return "sequence";
  if (type === "INDEX") return "index";
  if (type === "PACKAGE_BODY") return "package-body";
  if (type === "PACKAGE") return "package";
  if (type === "TYPE_BODY") return "type-body";
  return "type";
}

export function canonicalObjectBrowserPinnedTreeNodeIdentity(identity: PinnedTreeNodeIdentity, database: string): PinnedTreeNodeIdentity {
  // Some drivers expose database-level objects with the selected database as
  // their schema, while the sidebar represents the same objects without one.
  // Canonicalize only this alias; real schemas remain distinct.
  return identity.schema === database ? { ...identity, schema: "" } : identity;
}

export function canonicalizeObjectBrowserPinnedTreeNodeIdentity(context: ObjectBrowserPinnedTreeNodeContext): (identity: PinnedTreeNodeIdentity) => PinnedTreeNodeIdentity {
  return (identity) => canonicalObjectBrowserPinnedTreeNodeIdentity(identity, context.database);
}

export function objectBrowserRowPinnedTreeNodeIdentity(row: ObjectBrowserRow, context: ObjectBrowserPinnedTreeNodeContext): PinnedTreeNodeIdentity {
  return {
    connectionId: context.connectionId,
    database: context.database,
    schema: row.postgresSequenceIdentity?.schema ?? row.schema ?? context.schema ?? "",
    catalog: context.catalog || "",
    type: objectBrowserRowTreeNodeType(row.type),
    name: row.postgresSequenceIdentity?.name ?? row.name,
    signature: row.type === "FUNCTION" || row.type === "PROCEDURE" ? row.signature?.trim() || "" : "",
    id: row.id,
  };
}

export function objectBrowserRowMatchesPinnedTreeNode(row: ObjectBrowserRow, identity: PinnedTreeNodeIdentity, context: ObjectBrowserPinnedTreeNodeContext): boolean {
  return pinnedTreeNodeIdentityMatches(identity, objectBrowserRowPinnedTreeNodeIdentity(row, context), exactOracleTriggerMetadata(row.trigger) ? undefined : canonicalizeObjectBrowserPinnedTreeNodeIdentity(context));
}

function flattenTreeNodeIds(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...(node.children ? flattenTreeNodeIds(node.children) : [])]);
}

function objectBrowserRowObjectInfo(row: ObjectBrowserRow, schema?: string): ObjectInfo {
  return {
    name: row.name,
    object_type: row.type,
    schema,
    valid: row.valid,
    signature: row.signature || undefined,
    trigger: row.trigger,
    parent_schema: row.type === "INDEX" ? row.parentSchema : row.partitionParentSchema,
    parent_name: row.type === "INDEX" ? row.parentName : row.partitionParentName,
  };
}

function legacySchemaCandidates(row: ObjectBrowserRow, context: ObjectBrowserPinnedTreeNodeContext): Array<string | undefined> {
  const trigger = exactOracleTriggerMetadata(row.trigger);
  if (trigger) return [trigger.owner];
  const identity = objectBrowserRowPinnedTreeNodeIdentity(row, context);
  const canonicalIdentity = canonicalizeObjectBrowserPinnedTreeNodeIdentity(context)(identity);
  return [...new Set([row.schema, context.schema, canonicalIdentity.schema, undefined].map((schema) => schema?.trim() || undefined))];
}

/**
 * Builds the historical bare IDs emitted by each sidebar layout. The current
 * v2 key is identity-based, but old persisted pins contain only these IDs.
 */
export function objectBrowserRowLegacyPinnedTreeNodeIds(row: ObjectBrowserRow, context: ObjectBrowserPinnedTreeNodeContext): string[] {
  const parentId = context.sidebarParentId || `${context.connectionId}:${context.database}`;
  const legacyIds = new Set<string>();
  for (const schema of legacySchemaCandidates(row, context)) {
    const object = objectBrowserRowObjectInfo(row, schema);
    const simpleNodes =
      row.type === "TABLE" || row.type === "VIEW" || row.type === "MATERIALIZED_VIEW"
        ? buildTableTreeNodes({
            nodeId: parentId,
            connectionId: context.connectionId,
            database: context.database,
            schema,
            tables: [
              {
                name: row.name,
                table_type: row.type,
                valid: row.valid,
                comment: row.comment,
                parent_schema: row.partitionParentSchema,
                parent_name: row.partitionParentName,
              },
            ],
          })
        : buildSimpleObjectTreeNodes({ nodeId: parentId, connectionId: context.connectionId, database: context.database, schema, objects: [object] });
    for (const id of flattenTreeNodeIds(simpleNodes)) legacyIds.add(id);

    const groupedNodes = buildGroupedObjectTreeNodes({ nodeId: parentId, connectionId: context.connectionId, database: context.database, schema, objects: [object] });
    for (const group of groupedNodes) {
      for (const id of flattenTreeNodeIds(group.children || [])) legacyIds.add(id);
    }
  }
  return [...legacyIds];
}

export function normalizeObjectBrowserType(type: string): ObjectBrowserRow["type"] | null {
  const value = type.trim().toUpperCase();
  const normalized = value.replace(/[\s-]+/g, "_");
  // These objects have their own sidebar paths. They must not fall through as tables.
  if (normalized === "SYNONYM" || normalized === "JOB") return null;
  if (normalized === "INDEX") return "INDEX";
  if (normalized.includes("PACKAGE_BODY")) return "PACKAGE_BODY";
  if (normalized.includes("TYPE_BODY")) return "TYPE_BODY";
  if (normalized.includes("PACKAGE")) return "PACKAGE";
  if (normalized.includes("TRIGGER")) return "TRIGGER";
  if (normalized.includes("EVENT")) return "EVENT";
  if (normalized.includes("TYPE")) return "TYPE";
  if (normalized.includes("MATERIALIZED_VIEW")) return "MATERIALIZED_VIEW";
  if (value.includes("VIEW")) return "VIEW";
  if (value.includes("SEQ")) return "SEQUENCE";
  if (value.includes("PROC")) return "PROCEDURE";
  if (value.includes("FUNC")) return "FUNCTION";
  return "TABLE";
}

export function buildObjectBrowserRows(options: { objects: ObjectInfo[]; database: string; fallbackSchema: string; rowSchema?: string; databaseType?: DatabaseType }): ObjectBrowserRow[] {
  const seen = new Map<string, number>();
  const rows = options.objects.flatMap<ObjectBrowserRow>((object) => {
    const exactTrigger = exactOracleTriggerObjectMetadata(object);
    if (exactTrigger) {
      const baseId = oracleTriggerIdentityKey(exactTrigger);
      const index = seen.get(baseId) ?? 0;
      seen.set(baseId, index + 1);
      return [
        {
          id: `${baseId}:${index}`,
          name: exactTrigger.name,
          displayName: exactTrigger.name,
          schema: exactTrigger.owner,
          type: "TRIGGER" as const,
          valid: object.trigger?.valid ?? object.valid,
          trigger: object.trigger,
          comment: object.comment,
          created_at: object.created_at,
          updated_at: object.updated_at,
        },
      ];
    }
    const type = normalizeObjectBrowserType(object.object_type);
    if (!type) return [];
    // Table-like identifiers are DDL targets. MySQL-family databases allow
    // leading/trailing spaces inside quoted names, so only those rows keep the
    // driver-reported name and normalize the display text; trimming would make
    // `ALTER TABLE` address a different table (#14905). Other dialects keep
    // their normalized name, preserving the pre-fix behavior.
    const exactSequence = preservesExactSequenceIdentifier(options.databaseType, type);
    const preserveIdentifier = preservesExactTableIdentifier(options.databaseType, type) || exactSequence;
    const postgresSequenceIdentity = type === "SEQUENCE" && options.databaseType === "postgres" ? { name: object.name, schema: object.schema ?? options.rowSchema } : undefined;
    const name = type === "INDEX" || preserveIdentifier ? object.name : normalizeDatabaseObjectName(object.name);
    if (!name.trim() && !postgresSequenceIdentity?.name && !(exactSequence && name)) return [];
    const objectSchema = type === "INDEX" || preserveIdentifier ? object.schema : object.schema ? normalizeDatabaseObjectName(object.schema) : undefined;
    const schema = objectSchema || options.rowSchema;
    const signature = routineSignatureForDisplay(type, object.signature);
    const displayNameBase = preserveIdentifier ? name.trim() || name : name;
    const displayName = signature === undefined ? displayNameBase : `${displayNameBase}(${signature})`;
    const nameSpaces = preserveIdentifier ? objectBrowserNameSpaces(name) : undefined;
    const signatureIdPart = signature === undefined ? "" : `:${signature}`;
    const baseId = postgresSequenceIdentity ? `SEQUENCE:${JSON.stringify([postgresSequenceIdentity.schema ?? options.fallbackSchema, postgresSequenceIdentity.name])}` : `${schema || options.fallbackSchema || options.database}:${name}:${type}${signatureIdPart}`;
    const index = seen.get(baseId) ?? 0;
    seen.set(baseId, index + 1);
    return [
      {
        id: `${baseId}:${index}`,
        name,
        displayName,
        ...(nameSpaces ? { nameSpaces } : {}),
        schema,
        ...(postgresSequenceIdentity ? { postgresSequenceIdentity } : {}),
        type,
        foreignTable: isForeignTableObjectType(object.object_type) || undefined,
        valid: object.valid,
        signature,
        comment: object.comment,
        created_at: object.created_at,
        updated_at: object.updated_at,
        trigger: object.trigger,
        parentSchema: type === "INDEX" ? (object.parent_schema ?? undefined) : undefined,
        parentName: type === "INDEX" ? (object.parent_name ?? undefined) : undefined,
        partitionParentSchema: type !== "INDEX" && object.parent_schema ? normalizeDatabaseObjectName(object.parent_schema) : undefined,
        partitionParentName: type !== "INDEX" && object.parent_name ? normalizeDatabaseObjectName(object.parent_name) : undefined,
      },
    ];
  });

  markPartitionRows(rows, options.fallbackSchema || options.database);
  return rows;
}

export function buildMongoObjectBrowserRows(options: { collections: Array<{ name: string; kind?: string | null }>; database: string }): ObjectBrowserRow[] {
  const seen = new Map<string, number>();
  return options.collections.flatMap((collection) => {
    const name = collection.name;
    if (!name) return [];
    const collectionKind = toMongoCollectionKind(collection.kind);
    const type: ObjectBrowserRow["type"] = collectionKind === "view" ? "VIEW" : "TABLE";
    const baseId = `${options.database}:${name}:${type}:${collectionKind}`;
    const index = seen.get(baseId) ?? 0;
    seen.set(baseId, index + 1);
    return [
      {
        id: `${baseId}:${index}`,
        name,
        displayName: name,
        type,
        collectionKind,
      },
    ];
  });
}

function routineSignatureForDisplay(type: ObjectBrowserRow["type"], signature: string | null | undefined): string | undefined {
  if (type !== "PROCEDURE" && type !== "FUNCTION") return undefined;
  if (signature == null) return undefined;
  return signature.trim();
}

function markPartitionRows(rows: ObjectBrowserRow[], fallbackSchema: string) {
  const tableByKey = new Map<string, ObjectBrowserRow>();
  for (const row of rows) {
    if (row.type !== "TABLE") continue;
    tableByKey.set(objectKey(row, fallbackSchema), row);
  }

  const partitionCountByParent = new Map<string, number>();
  for (const row of rows) {
    if (row.type !== "TABLE") continue;
    const parentName = row.partitionParentName || partitionParentName(row.name);
    if (!parentName) continue;
    const parentKey = objectKey({ ...row, schema: row.partitionParentSchema || row.schema, name: parentName }, fallbackSchema);
    const parent = tableByKey.get(parentKey);
    if (!parent || parent.id === row.id) continue;
    row.partitionParentId = parent.id;
    partitionCountByParent.set(parent.id, (partitionCountByParent.get(parent.id) ?? 0) + 1);
  }

  for (const row of rows) {
    row.partitionCount = partitionCountByParent.get(row.id);
  }
}

export type ObjectBrowserRowSorter = (rows: ObjectBrowserRow[]) => ObjectBrowserRow[];

/**
 * Flattens the object rows into render order: roots first, each followed by its
 * partition children — recursively, because a PostgreSQL partition can itself be
 * a partitioned parent (a second-level sub-partitioned table).
 *
 * `depths` carries each partition row's nesting level so the caller can indent
 * it; roots are 0.
 *
 * `rows`/`matchingRows` are expected to be pre-filtered by the caller's type
 * filter. When `query` is non-empty the tree is force-expanded so a deep match
 * and the ancestors leading to it stay visible even while collapsed.
 */
export function groupObjectBrowserRows(options: { rows: readonly ObjectBrowserRow[]; matchingRows: readonly ObjectBrowserRow[]; query: string; expandedPartitionParentIds: ReadonlySet<string>; sortRows: ObjectBrowserRowSorter }): { rows: ObjectBrowserRow[]; depths: Map<string, number> } {
  const { rows, matchingRows, query, expandedPartitionParentIds, sortRows } = options;
  const candidateIds = new Set(rows.map((row) => row.id));
  const matchingIds = new Set(matchingRows.map((row) => row.id));
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const partitionRowsByParentId = new Map<string, ObjectBrowserRow[]>();
  for (const row of rows) {
    if (!row.partitionParentId) continue;
    const group = partitionRowsByParentId.get(row.partitionParentId) ?? [];
    group.push(row);
    partitionRowsByParentId.set(row.partitionParentId, group);
  }

  // A deep match must be reachable: pull in every ancestor that leads to it, or
  // the match would be filtered out as an orphaned sub-partition.
  const ancestorIdsWithMatchingPartitions = new Set<string>();
  if (query) {
    for (const row of matchingRows) {
      let ancestorId = row.partitionParentId;
      while (ancestorId && !ancestorIdsWithMatchingPartitions.has(ancestorId)) {
        ancestorIdsWithMatchingPartitions.add(ancestorId);
        ancestorId = rowById.get(ancestorId)?.partitionParentId;
      }
    }
  }

  const rootRows = rows.filter((row) => {
    if (row.partitionParentId) return false;
    if (!query) return true;
    return matchingIds.has(row.id) || ancestorIdsWithMatchingPartitions.has(row.id);
  });
  const result: ObjectBrowserRow[] = [];
  const depths = new Map<string, number>();

  const appendPartitions = (parent: ObjectBrowserRow, depth: number) => {
    const partitions = partitionRowsByParentId.get(parent.id)?.filter((partition) => candidateIds.has(partition.id));
    if (!partitions?.length) return;
    // Search force-expands the tree so every match (and its ancestor chain) is visible.
    if (!query && !expandedPartitionParentIds.has(parent.id)) return;
    const parentMatches = matchingIds.has(parent.id);
    const visiblePartitions = query && !parentMatches ? partitions.filter((partition) => matchingIds.has(partition.id) || ancestorIdsWithMatchingPartitions.has(partition.id)) : partitions;
    for (const partition of sortRows(visiblePartitions)) {
      result.push(partition);
      depths.set(partition.id, depth);
      appendPartitions(partition, depth + 1);
    }
  };

  for (const row of sortRows(rootRows)) {
    result.push(row);
    depths.set(row.id, 0);
    appendPartitions(row, 1);
  }

  return { rows: result, depths };
}

function objectKey(row: Pick<ObjectBrowserRow, "schema" | "name" | "type">, fallbackSchema: string) {
  return `${row.type}\0${(row.schema || fallbackSchema).toLowerCase()}\0${row.name.toLowerCase()}`;
}

function partitionParentName(name: string): string | null {
  const match = /^(.*)_p\d{4,}$/.exec(name);
  return match?.[1] || null;
}

export function filterObjectBrowserRows(rows: ObjectBrowserRow[], query: string): ObjectBrowserRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  const regex = parseSlashDelimitedRegexQuery(query.trim());
  if (regex) {
    // Object type labels ("TABLE", "VIEW", "PROCEDURE", ...) are deliberately
    // not searchable: a query like "TAB" would otherwise match every TABLE row
    // via its type label (issue #6488). The type filter buttons cover type
    // scoping, and every other search path (sidebar tree, backend metadata)
    // matches names and comments only.
    return rows.filter((row) => [row.displayName, row.name, row.comment].filter(Boolean).some((value) => regex.test(String(value))));
  }
  return rows.filter((row) => {
    // Let omitted underscores match object names without changing comment or explicit underscore searches.
    const matchesName = [row.displayName, row.name].filter(Boolean).some((value) => {
      const name = String(value).toLowerCase();
      return name.includes(q) || name.replace(/_/g, "").includes(q);
    });
    return matchesName || !!row.comment?.toLowerCase().includes(q);
  });
}

export function countObjectBrowserRowsByFilter(rows: ObjectBrowserRow[]): ObjectBrowserFilterCounts {
  const counts: ObjectBrowserFilterCounts = {
    all: rows.length,
    tables: 0,
    views: 0,
    materializedViews: 0,
    procedures: 0,
    functions: 0,
    triggers: 0,
    events: 0,
    sequences: 0,
    indexes: 0,
    packages: 0,
    types: 0,
  };

  for (const row of rows) {
    if (row.type === "TABLE") counts.tables++;
    else if (row.type === "VIEW") counts.views++;
    else if (row.type === "MATERIALIZED_VIEW") counts.materializedViews++;
    else if (row.type === "PROCEDURE") counts.procedures++;
    else if (row.type === "FUNCTION") counts.functions++;
    else if (row.type === "TRIGGER") counts.triggers++;
    else if (row.type === "EVENT") counts.events++;
    else if (row.type === "SEQUENCE") counts.sequences++;
    else if (row.type === "INDEX") counts.indexes++;
    else if (row.type === "PACKAGE" || row.type === "PACKAGE_BODY") counts.packages++;
    else if (row.type === "TYPE" || row.type === "TYPE_BODY") counts.types++;
  }

  return counts;
}

export function summarizeObjectBrowserSearch(rows: ObjectBrowserRow[], query: string): { matchingRows: ObjectBrowserRow[]; counts: ObjectBrowserFilterCounts } {
  const matchingRows = filterObjectBrowserRows(rows, query);
  return { matchingRows, counts: countObjectBrowserRowsByFilter(matchingRows) };
}

export function sortObjectBrowserRows(rows: ObjectBrowserRow[], key: ObjectBrowserSortKey, direction: ObjectBrowserSortDirection): ObjectBrowserRow[] {
  const multiplier = direction === "asc" ? 1 : -1;
  // Sort by natural visible name, matching the sidebar tree ordering
  // (see fix "keep tables sorted by visible name" and issue #3604).
  return [...rows].sort((left, right) => {
    const compared = key === "name" ? compareDatabaseObjectNames(left.displayName, right.displayName) : compareObjectBrowserValue(left[key], right[key], key, direction);
    if (compared !== 0) return compared * multiplier;
    return compareDatabaseObjectNames(left.displayName, right.displayName);
  });
}

export function initialObjectBrowserSortDirection(key: ObjectBrowserSortKey): ObjectBrowserSortDirection {
  return key === "created_at" || key === "updated_at" || key === "estimatedRows" || key === "totalBytes" || key === "autoIncrement" ? "desc" : "asc";
}

export function formatObjectBrowserTimestamp(value: string | null | undefined): string {
  const text = value?.trim();
  if (!text) return "";
  return text
    .replace("T", " ")
    .replace(/\.\d+(?=$|[+-]\d{2}(?::?\d{2})?$)/, "")
    .replace(/(?:Z|[+-]\d{2}(?::?\d{2})?)$/, "");
}

export function formatObjectBrowserCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  return new Intl.NumberFormat().format(value);
}

/** Groups the digits like the row count does, without losing precision on values past 2^53 (BIGINT UNSIGNED). */
export function formatObjectBrowserAutoIncrement(value: string | null | undefined): string {
  const text = value?.trim();
  if (!text) return "";
  return /^\d+$/.test(text) ? new Intl.NumberFormat().format(BigInt(text)) : text;
}

export function formatObjectBrowserBytes(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let size = Math.max(0, value);
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  const fractionDigits = unitIndex === 0 || size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(fractionDigits)} ${units[unitIndex]}`;
}

function compareObjectBrowserValue(left: string | number | null | undefined, right: string | number | null | undefined, key: ObjectBrowserSortKey, direction: ObjectBrowserSortDirection): number {
  if (key === "estimatedRows" || key === "totalBytes") {
    return compareObjectBrowserNumber(left, right, direction);
  }
  const leftText = normalizeSortValue(left);
  const rightText = normalizeSortValue(right);
  if (!leftText && !rightText) return 0;
  if (!leftText) return direction === "asc" ? 1 : -1;
  if (!rightText) return direction === "asc" ? -1 : 1;
  if (key === "created_at" || key === "updated_at") return leftText.localeCompare(rightText);
  return leftText.localeCompare(rightText, undefined, { numeric: true, sensitivity: "base" });
}

function compareObjectBrowserNumber(left: string | number | null | undefined, right: string | number | null | undefined, direction: ObjectBrowserSortDirection): number {
  const leftNumber = normalizeSortNumber(left);
  const rightNumber = normalizeSortNumber(right);
  if (leftNumber === null && rightNumber === null) return 0;
  if (leftNumber === null) return direction === "asc" ? 1 : -1;
  if (rightNumber === null) return direction === "asc" ? -1 : 1;
  return leftNumber - rightNumber;
}

function normalizeSortValue(value: string | number | null | undefined): string {
  if (typeof value === "number") return String(value);
  return value?.trim() ?? "";
}

function normalizeSortNumber(value: string | number | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
