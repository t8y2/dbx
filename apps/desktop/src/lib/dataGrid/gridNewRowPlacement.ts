/**
 * Display placement for pending draft rows in the data grid.
 *
 * Pending rows live in an append-ordered buffer and the database has no row
 * order of its own, so "insert above/below a selected row" is a display-only
 * concept that lasts until the pending changes are saved. Each pending row
 * carries an optional placement (anchor row + above/below); the anchor is
 * resolved at render time by `buildOrderedGridRows`, which merges the pending
 * rows into the loaded source rows accordingly.
 */

export type GridNewRowPosition = "above" | "below";

/** User-facing insert position state; `"end"` maps to a null placement. */
export type GridInsertRowPosition = GridNewRowPosition | "end";

export interface GridNewRowPlacement {
  /** Row id of the anchor: `>= 0` for a source row (its sourceIndex), `< 0` for another pending row (its stable token negated). */
  anchorId: number;
  position: GridNewRowPosition;
}

export interface GridNewRowMeta {
  /** Stable per-row token (> 0) that survives splices of the pending buffer. */
  token: number;
  /** Display placement; `null` appends at the end of the result. */
  placement: GridNewRowPlacement | null;
  /** Source result row for a cloned pending row, when it has one. */
  sourceIndex?: number;
  /** Columns whose values differ from the cloned source row. */
  editedColumns?: number[];
  /** Blank row allocated by Add Row that has not had a value changed yet. */
  untouched?: boolean;
}

export type GridOrderedRowEntry = { kind: "source"; sourceIndex: number } | { kind: "new"; newIndex: number };

interface GridOrderedRowNode {
  entry: GridOrderedRowEntry;
  previous: GridOrderedRowNode | null;
  next: GridOrderedRowNode | null;
}

/**
 * Merge pending rows into the source rows in display order.
 *
 * `sourceIndices` is the loaded row order (server sort / local filter applied).
 * Rows anchored "below" a target cluster in creation order right after it; rows
 * anchored "above" cluster immediately before it. An anchor that is absent from
 * the current source order (its source row was filtered out, or the anchored
 * pending row was deleted) falls back to the end of the list.
 *
 * Anchors only ever reference rows that already exist, so processing pending
 * rows in creation order keeps every anchor placed before it is referenced.
 */
export function buildOrderedGridRows(sourceIndices: readonly number[], newRowMeta: readonly GridNewRowMeta[], newRowCount: number): GridOrderedRowEntry[] {
  // No anchor lookup or linked list is needed for ordinary browsing and
  // append-only inserts. Pending rows still use the original creation order.
  if (!newRowCount || !newRowMeta.some((meta) => meta?.placement)) {
    const order: GridOrderedRowEntry[] = sourceIndices.map((sourceIndex) => ({ kind: "source", sourceIndex }));
    for (let newIndex = 0; newIndex < newRowCount; newIndex++) order.push({ kind: "new", newIndex });
    return order;
  }
  const list: { head: GridOrderedRowNode | null; tail: GridOrderedRowNode | null } = {
    head: null,
    tail: null,
  };
  const sourceNodes = new Map<number, GridOrderedRowNode>();
  const pendingTokenNodes = new Map<number, GridOrderedRowNode>();
  const belowTailNodes = new Map<number, GridOrderedRowNode>();

  const append = (node: GridOrderedRowNode) => {
    if (!list.tail) {
      list.head = node;
      list.tail = node;
      return;
    }
    list.tail.next = node;
    node.previous = list.tail;
    list.tail = node;
  };

  const insertBefore = (anchor: GridOrderedRowNode, node: GridOrderedRowNode) => {
    node.previous = anchor.previous;
    node.next = anchor;
    if (anchor.previous) anchor.previous.next = node;
    else list.head = node;
    anchor.previous = node;
  };

  const insertAfter = (anchor: GridOrderedRowNode, node: GridOrderedRowNode) => {
    node.previous = anchor;
    node.next = anchor.next;
    if (anchor.next) anchor.next.previous = node;
    else list.tail = node;
    anchor.next = node;
  };

  for (const sourceIndex of sourceIndices) {
    const node: GridOrderedRowNode = {
      entry: { kind: "source", sourceIndex },
      previous: null,
      next: null,
    };
    append(node);
    if (!sourceNodes.has(sourceIndex)) sourceNodes.set(sourceIndex, node);
  }

  for (let index = 0; index < newRowCount; index++) {
    const meta = newRowMeta[index];
    const node: GridOrderedRowNode = {
      entry: { kind: "new", newIndex: index },
      previous: null,
      next: null,
    };
    const anchorId = meta?.placement?.anchorId;
    if (anchorId === undefined) {
      append(node);
      if (meta) pendingTokenNodes.set(meta.token, node);
      continue;
    }

    const anchorNode = anchorId >= 0 ? sourceNodes.get(anchorId) : pendingTokenNodes.get(-anchorId);
    if (!anchorNode) {
      append(node);
      pendingTokenNodes.set(meta.token, node);
      continue;
    }

    if (meta.placement!.position === "above") {
      insertBefore(anchorNode, node);
    } else {
      const insertAfterNode = belowTailNodes.get(anchorId) ?? anchorNode;
      insertAfter(insertAfterNode, node);
      belowTailNodes.set(anchorId, node);
    }
    pendingTokenNodes.set(meta.token, node);
  }

  const order: GridOrderedRowEntry[] = [];
  let current = list.head;
  while (current) {
    order.push(current.entry);
    current = current.next;
  }
  return order;
}

// Placement needs only anchor positions, their predecessors (to distinguish
// gaps before "above" inserts), and the last position for appends. Resolve
// explicit source IDs before status filtering can hide an anchor.
export function gridInserts(source: number | readonly number[], meta: readonly GridNewRowMeta[], newRowCount: number) {
  const count = typeof source === "number" ? source : source.length;
  const anchors = new Set<number>();
  if (count > 0) anchors.add(count - 1);
  let placements = meta;
  if (typeof source !== "number") {
    const wanted = new Set<number>();
    for (const row of meta) {
      const id = row?.placement?.anchorId;
      if (id !== undefined && id >= 0) wanted.add(id);
    }
    const sourcePositions = new Map<number, number>();
    for (let i = 0; i < count && wanted.size; i++) {
      const id = source[i]!;
      if (wanted.delete(id)) sourcePositions.set(id, i);
    }
    placements = meta.map((row) => {
      const placement = row?.placement;
      if (!placement || placement.anchorId < 0) return row;
      const anchorId = sourcePositions.get(placement.anchorId);
      return { ...row, placement: anchorId === undefined ? null : { ...placement, anchorId } };
    });
  }
  for (const row of placements) {
    const id = row?.placement?.anchorId;
    if (id === undefined || id < 0 || id >= count || !Number.isInteger(id)) continue;
    anchors.add(id);
    if (id > 0) anchors.add(id - 1);
  }
  const entries = buildOrderedGridRows(
    [...anchors].sort((a, b) => a - b),
    placements,
    newRowCount,
  );
  const offsets: number[] = [];
  const positions: number[] = [];
  const ids: number[] = [];
  const byNewIndex: number[] = [];
  let before = 0;
  for (const entry of entries) {
    if (entry.kind === "source") {
      before = entry.sourceIndex + 1;
      continue;
    }
    // Each insert occupies one display position but no source position.
    const position = before + ids.length;
    offsets.push(before);
    positions.push(position);
    ids.push(-entry.newIndex - 1);
    byNewIndex[entry.newIndex] = position;
  }
  return {
    pendingIds(editingRowId?: number) {
      if (editingRowId === undefined || editingRowId < 0) return ids;
      const index = typeof source === "number" ? editingRowId : source.indexOf(editingRowId);
      if (!Number.isInteger(index) || index < 0 || index >= count) return ids;
      const result = ids.slice();
      result.splice(lowerBound(offsets, index + 1), 0, editingRowId);
      return result;
    },
    // Stream the merge into the final ID list. A hidden source row still
    // determines placement, but needs no node or reverse-map entry.
    ids(visible?: (id: number) => boolean) {
      const result: number[] = [];
      if (!visible) result.length = count + ids.length;
      let written = 0;
      let next = 0;
      for (let i = 0; i < count; i++) {
        while (offsets[next] === i) result[written++] = ids[next++]!;
        const id = typeof source === "number" ? i : source[i]!;
        if (!visible || visible(id)) result[written++] = id;
      }
      while (next < ids.length) result[written++] = ids[next++]!;
      return result;
    },
    idAt(index: number) {
      const prior = lowerBound(positions, index);
      return positions[prior] === index ? ids[prior] : index - prior;
    },
    indexOf(id: number) {
      if (id < 0) return byNewIndex[-id - 1] ?? -1;
      return id < count ? id + lowerBound(offsets, id + 1) : -1;
    },
  };
}

function lowerBound(sorted: readonly number[], value: number) {
  let start = 0;
  let end = sorted.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (sorted[middle] < value) start = middle + 1;
    else end = middle;
  }
  return start;
}
