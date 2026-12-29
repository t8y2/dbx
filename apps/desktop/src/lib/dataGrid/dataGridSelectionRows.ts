import type { CellValue } from "./cellValue";
import type { GridRowModel } from "./gridDisplayRows";

export interface DataGridSelectionRow {
  id: number;
  sourceIndex?: number;
  isNew?: boolean;
  isDraft?: boolean;
}

export interface RowIdentityToken {
  key: string;
  occurrence: number;
}

export type SelectionRows = readonly DataGridSelectionRow[] | GridRowModel;
type Data = readonly (readonly CellValue[])[];

export function rowAt(items: SelectionRows, index: number): DataGridSelectionRow | undefined {
  return "idAt" in items ? items.at(index) : items[index];
}

export function selectedSourceIndexes(items: SelectionRows, selected: ReadonlySet<number>) {
  // The model's row IDs are source indexes except for inserts and drafts.
  // Preserve display order even when the user selected rows in reverse.
  if ("idAt" in items && selected.size === 1) {
    const id = selected.values().next().value!;
    const source = rowAt(items, items.indexOf(id))?.sourceIndex;
    return source === undefined ? [] : [source];
  }
  const indexes: number[] = [];
  if ("idAt" in items) {
    for (let i = 0; i < items.dataLength; i++) {
      const id = items.idAt(i)!;
      if (id >= 0 && selected.has(id)) indexes.push(id);
    }
    return indexes;
  }
  for (const item of items) {
    if (item?.sourceIndex !== undefined && selected.has(item.id)) indexes.push(item.sourceIndex);
  }
  return indexes;
}

function serializeCellValue(value: CellValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return `string:${value.length}:${value}`;
  if (typeof value === "boolean") return value ? "boolean:1" : "boolean:0";
  if (Number.isNaN(value)) return "number:NaN";
  if (Object.is(value, -0)) return "number:-0";
  return `number:${String(value)}`;
}

function rowIdentityKey(row: readonly CellValue[], indexes: readonly number[]): string {
  if (indexes.length === 1) return serializeCellValue(row[indexes[0]] ?? null);
  return indexes.map((index) => serializeCellValue(row[index] ?? null)).join("\u0000");
}

function rowTokenKey(token: RowIdentityToken): string {
  return `${token.key}\u0003${token.occurrence}`;
}

// A range has at most two endpoints, and a viewport anchor has one.
// Compare one field at a time so repeated leading columns stay cheap.
function matchesKey(row: readonly CellValue[], indexes: readonly number[], key: string) {
  let offset = 0;
  for (let i = 0; i < indexes.length; i++) {
    const index = indexes[i]!;
    if (offset) {
      if (key[offset] !== "\u0000") return false;
      offset++;
    }
    const part = serializeCellValue(row[index] ?? null);
    if (!key.startsWith(part, offset)) return false;
    offset += part.length;
  }
  return offset === key.length;
}

// The first encoded field is only a rejection filter. Embedded NULs can
// shorten this prefix, so a hit always needs a full typed key comparison.
function prefix(key: string) {
  const end = key.indexOf("\u0000");
  return end < 0 ? key : key.slice(0, end);
}

function createRowMatcher(indexes: readonly number[], keys: ReadonlySet<string>) {
  // Compare range endpoints directly. For arbitrary row/cell sets use
  // indexed membership so work per row never grows with selection size.
  if (keys.size <= 2) {
    const [first, second] = keys;
    return (row: readonly CellValue[]) => {
      if (first !== undefined && matchesKey(row, indexes, first)) return first;
      if (second !== undefined && matchesKey(row, indexes, second)) return second;
      return undefined;
    };
  }
  const prefixes = indexes.length > 1 ? new Set(Array.from(keys, prefix)) : undefined;
  return (row: readonly CellValue[]) => {
    if (prefixes && !prefixes.has(prefix(serializeCellValue(row[indexes[0]] ?? null)))) return undefined;
    const key = rowIdentityKey(row, indexes);
    return keys.has(key) ? key : undefined;
  };
}

// Duplicate ordinals are counted in source order, before display filtering.
// Retain counts for requested keys only. Never retain rows across refreshes.
function scanMatches(rows: Data, indexes: readonly number[], keys: ReadonlySet<string>, end: number, visit: (source: number, token: RowIdentityToken) => boolean, known?: ReadonlyMap<number, string>) {
  if (!keys.size) return;
  const match = createRowMatcher(indexes, keys);
  const counts = new Map<string, number>();
  for (let source = 0; source < end; source++) {
    const row = rows[source];
    if (!row) continue;
    const key = known?.get(source) ?? match(row);
    if (key === undefined) continue;
    const occurrence = counts.get(key) ?? 0;
    counts.set(key, occurrence + 1);
    if (visit(source, { key, occurrence })) break;
  }
}

export function captureRowTokens(rows: Data, indexes: readonly number[], sources: Iterable<number | undefined>) {
  const requested = new Map<number, string>();
  const keys = new Set<string>();
  let end = 0;
  for (const source of sources) {
    if (source === undefined || requested.has(source) || !rows[source]) continue;
    const key = rowIdentityKey(rows[source], indexes);
    requested.set(source, key);
    keys.add(key);
    end = Math.max(end, source + 1);
  }
  const tokens = new Map<number, RowIdentityToken>();
  // For a cell or range the original rows are still available. Count
  // preceding duplicates directly, without serializing every candidate.
  if (requested.size <= 2) {
    for (const [source, key] of [...requested].sort(([a], [b]) => a - b)) {
      const target = indexes.map((index) => rows[source]![index] ?? null);
      let occurrence = 0;
      candidates: for (let i = 0; i < source; i++) {
        const row = rows[i];
        if (!row) continue;
        for (let j = 0; j < indexes.length; j++) {
          if (!Object.is(row[indexes[j]!] ?? null, target[j])) continue candidates;
        }
        occurrence++;
      }
      tokens.set(source, { key, occurrence });
    }
    return tokens;
  }
  scanMatches(
    rows,
    indexes,
    keys,
    end,
    (source, token) => {
      if (requested.has(source)) tokens.set(source, token);
      return false;
    },
    requested,
  );
  return tokens;
}

export function restoreRowIndexes(rows: Data, indexes: readonly number[], items: SelectionRows, targets: Iterable<RowIdentityToken>) {
  const keys = new Set<string>();
  const wanted = new Set<string>();
  for (const token of targets) {
    keys.add(token.key);
    wanted.add(rowTokenKey(token));
  }
  const bySource = new Map<number, string>();
  scanMatches(rows, indexes, keys, rows.length, (source, token) => {
    const id = rowTokenKey(token);
    if (wanted.delete(id)) bySource.set(source, id);
    return !wanted.size;
  });
  const positions = new Map<string, number>();
  if ("idAt" in items) {
    for (const [source, id] of bySource) {
      const index = items.indexOf(source);
      if (index >= 0) positions.set(id, index);
    }
  } else {
    items.forEach((item, index) => {
      const id = item.sourceIndex === undefined ? undefined : bySource.get(item.sourceIndex);
      if (id !== undefined) positions.set(id, index);
    });
  }
  return (token: RowIdentityToken) => positions.get(rowTokenKey(token));
}
