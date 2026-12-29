import type { EditableStructureColumn, EditableStructureIndex } from "@/lib/table/tableStructureEditorSql";

/**
 * Ordered composite primary-key column helpers (#17603).
 *
 * Key membership stays on `column.isPrimaryKey`; the key's column order lives
 * in a separate ordered list of column draft ids so the emitted
 * `PRIMARY KEY (...)` follows what the user configured instead of the table's
 * physical column order.
 */

function primaryKeyMembers(columns: readonly EditableStructureColumn[]): EditableStructureColumn[] {
  return columns.filter((column) => column.isPrimaryKey && !column.markedForDrop);
}

export function sameColumnIdList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Restricts `orderIds` to the active primary-key members (keeping their order)
 * and appends members that are not listed yet, in table order — newly checked
 * key columns therefore join the end of the key.
 */
export function reconcilePrimaryKeyOrderIds(columns: readonly EditableStructureColumn[], orderIds: readonly string[]): string[] {
  const members = primaryKeyMembers(columns);
  const memberIds = new Set(members.map((column) => column.id));
  const seen = new Set<string>();
  const reconciled: string[] = [];
  for (const id of orderIds) {
    if (!memberIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    reconciled.push(id);
  }
  for (const member of members) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    reconciled.push(member.id);
  }
  return reconciled;
}

export function orderedPrimaryKeyColumns(columns: readonly EditableStructureColumn[], orderIds: readonly string[]): EditableStructureColumn[] {
  const byId = new Map(columns.map((column) => [column.id, column]));
  return reconcilePrimaryKeyOrderIds(columns, orderIds).flatMap((id) => {
    const column = byId.get(id);
    return column ? [column] : [];
  });
}

export function movePrimaryKeyOrderId(orderIds: readonly string[], id: string, direction: -1 | 1): string[] | null {
  const from = orderIds.indexOf(id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= orderIds.length) return null;
  const next = [...orderIds];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

/**
 * Translates draft column ids across a metadata replacement (for example the
 * post-save refresh, where `existing:<name>` ids change for renamed and newly
 * persisted columns). Matching is by the draft column name on both sides —
 * the saved draft names are the metadata names after the save completes.
 * Lookup maps are built once so the caller can map both the order and baseline.
 */
export function createPrimaryKeyColumnIdMapper(previousColumns: readonly EditableStructureColumn[], nextColumns: readonly EditableStructureColumn[]): (ids: readonly string[]) => string[] {
  const exact = new Map<string, string[]>();
  const trimmed = new Map<string, string[]>();
  const lower = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, id: string) => {
    const list = map.get(key);
    if (list) list.push(id);
    else map.set(key, [id]);
  };
  for (const column of nextColumns) {
    push(exact, column.name, column.id);
    push(trimmed, column.name.trim(), column.id);
    push(lower, column.name.trim().toLowerCase(), column.id);
  }
  const used = new Set<string>();
  const idMap = new Map<string, string>();
  const take = (map: Map<string, string[]>, key: string): string | undefined => {
    const list = map.get(key);
    if (!list) return undefined;
    while (list.length > 0 && used.has(list[0]!)) list.shift();
    return list[0];
  };
  for (const previous of previousColumns) {
    const trimmedName = previous.name.trim();
    const matched = take(exact, previous.name) ?? take(trimmed, trimmedName) ?? take(lower, trimmedName.toLowerCase());
    if (!matched) continue;
    used.add(matched);
    idMap.set(previous.id, matched);
  }
  return (ids) => (ids.length ? ids.map((id) => idMap.get(id) ?? id) : []);
}

export function mapPrimaryKeyColumnIds(previousColumns: readonly EditableStructureColumn[], nextColumns: readonly EditableStructureColumn[], ids: readonly string[]): string[] {
  if (!ids.length) return [];
  return createPrimaryKeyColumnIdMapper(previousColumns, nextColumns)(ids);
}

/**
 * Re-derives the key order when the persisted baseline (the introspected
 * PRIMARY order) changes — for example when the indexes facet finishes loading
 * after the columns facet, or after a metadata refresh.
 *
 * Membership-only edits keep the previous original members' relative order, so
 * the new baseline is rebased in place: original members keep their baseline
 * order while newly added members stay at the positions the user put them
 * (front, middle or end). Only when the user changed the relative order of the
 * previous original members is their whole order kept verbatim.
 */
export function adoptPrimaryKeyOrderOnBaselineChange(columns: readonly EditableStructureColumn[], currentOrderIds: readonly string[], previousBaseline: readonly string[], nextBaseline: readonly string[]): string[] {
  const memberIds = new Set(primaryKeyMembers(columns).map((column) => column.id));
  const reconciled = reconcilePrimaryKeyOrderIds(columns, currentOrderIds);
  const previousOriginal = previousBaseline.filter((id) => memberIds.has(id));
  const previousSet = new Set(previousOriginal);
  const currentOverPrevious = reconciled.filter((id) => previousSet.has(id));
  if (!sameColumnIdList(currentOverPrevious, previousOriginal)) return reconciled;
  const nextOriginal = nextBaseline.filter((id) => memberIds.has(id));
  const nextSet = new Set(nextOriginal);
  const sameMembers = previousOriginal.length === nextOriginal.length && previousOriginal.every((id) => nextSet.has(id));
  if (!sameMembers) {
    const ordered = [...nextOriginal];
    for (const id of reconciled) {
      if (!nextSet.has(id)) ordered.push(id);
    }
    return reconcilePrimaryKeyOrderIds(columns, ordered);
  }
  // Same persisted members in a new order: replace them slot by slot so added
  // members explicitly moved before/between originals keep their positions.
  let nextIndex = 0;
  const adopted = reconciled.map((id) => (previousSet.has(id) ? nextOriginal[nextIndex++]! : id));
  return reconcilePrimaryKeyOrderIds(columns, adopted);
}

/**
 * Draft column ids of the persisted primary key in the database's real key
 * order: the introspected `PRIMARY` index columns (`SEQ_IN_INDEX` order) when
 * available, otherwise the original physical column positions (which matches
 * the legacy table-order generation).
 */
export function originalPrimaryKeyOrderIds(columns: readonly EditableStructureColumn[], indexes: readonly EditableStructureIndex[]): string[] {
  const originalPkColumns = columns.filter((column) => column.original?.is_primary_key);
  if (!originalPkColumns.length) return [];
  const primaryIndex = indexes.find((index) => index.original?.is_primary && (index.original.columns?.length ?? 0) > 0)?.original;
  if (primaryIndex) {
    const mapped = mapOriginalPrimaryIndexColumns(primaryIndex.columns, originalPkColumns);
    if (mapped) return mapped;
  }
  return originalPkColumns
    .map((column, index) => ({ column, index }))
    .sort((left, right) => (left.column.originalPosition ?? Number.MAX_SAFE_INTEGER) - (right.column.originalPosition ?? Number.MAX_SAFE_INTEGER) || left.index - right.index)
    .map(({ column }) => column.id);
}

function mapOriginalPrimaryIndexColumns(names: readonly string[], originalPkColumns: readonly EditableStructureColumn[]): string[] | null {
  // Only trust the index metadata when it describes exactly the known key members:
  // a partial map (for example prefix-length keys) must not invent an order.
  if (names.length !== originalPkColumns.length) return null;
  const used = new Set<number>();
  const ordered: string[] = [];
  for (const name of names) {
    const rawTarget = name;
    const target = name.trim();
    let matched = originalPkColumns.findIndex((column, index) => !used.has(index) && (column.original?.name ?? "") === rawTarget);
    if (matched < 0) {
      matched = originalPkColumns.findIndex((column, index) => !used.has(index) && (column.original?.name ?? "").trim() === target);
    }
    if (matched < 0) {
      const lowerTarget = target.toLowerCase();
      matched = originalPkColumns.findIndex((column, index) => !used.has(index) && (column.original?.name ?? "").trim().toLowerCase() === lowerTarget);
    }
    if (matched < 0) return null;
    used.add(matched);
    ordered.push(originalPkColumns[matched]!.id);
  }
  return ordered;
}

export function primaryKeyOrderChanged(columns: readonly EditableStructureColumn[], orderIds: readonly string[], indexes: readonly EditableStructureIndex[]): boolean {
  const original = originalPrimaryKeyOrderIds(columns, indexes);
  const current = reconcilePrimaryKeyOrderIds(columns, orderIds);
  return !sameColumnIdList(current, original);
}
