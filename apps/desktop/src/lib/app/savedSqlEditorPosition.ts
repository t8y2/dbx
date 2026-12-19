import * as api from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageRemove } from "@/lib/backend/safeStorage";
import { sqlTextFingerprint } from "@/lib/sql/sqlTextFingerprint";
import type { QueryEditorSelection } from "@/types/database";

export const SAVED_SQL_EDITOR_POSITIONS_STORAGE_KEY = "dbx-saved-sql-editor-positions";

const MAX_SAVED_SQL_EDITOR_POSITIONS = 200;
const ANCHOR_CONTEXT_CHARS = 80;

export type SavedSqlEditorSelection = QueryEditorSelection;

export interface SavedSqlEditorViewport {
  scrollTop: number;
  scrollLeft: number;
}

export interface SavedSqlEditorFold {
  from: number;
  to: number;
}

export interface SavedSqlEditorFoldSnapshot {
  documentFingerprint: string;
  ranges: SavedSqlEditorFold[];
}

export interface SavedSqlEditorPosition {
  savedSqlId: string;
  selection: SavedSqlEditorSelection;
  /** Only the primary range has a text anchor for relocation after an edit. */
  selectionDocumentFingerprint?: string;
  viewport?: SavedSqlEditorViewport;
  folds?: SavedSqlEditorFoldSnapshot;
  anchor: {
    before: string;
    after: string;
    head: number;
    docLength: number;
  };
  updatedAt: number;
}

export type SavedSqlEditorPositionsUpdate = { type: "initialize"; positions: SavedSqlEditorPosition[] } | { type: "save"; position: SavedSqlEditorPosition } | { type: "remove"; savedSqlId: string };

export function savedSqlFoldDocument(sql: string): string {
  // CodeMirror stores line breaks as one character, including in files saved with CRLF.
  return sql.replace(/\r\n?/g, "\n");
}

export function createSavedSqlEditorFoldSnapshot(document: string, ranges: SavedSqlEditorFold[]): SavedSqlEditorFoldSnapshot {
  return { documentFingerprint: sqlTextFingerprint(document), ranges };
}

export function restoreSavedSqlEditorFoldSnapshot(snapshot: SavedSqlEditorFoldSnapshot | undefined, sql: string): SavedSqlEditorFoldSnapshot | undefined {
  if (!Array.isArray(snapshot?.ranges)) return undefined;
  const document = savedSqlFoldDocument(sql);
  if (snapshot.documentFingerprint !== sqlTextFingerprint(document)) return undefined;
  return {
    documentFingerprint: snapshot.documentFingerprint,
    ranges: snapshot.ranges.filter((range) => range && Number.isInteger(range.from) && Number.isInteger(range.to) && range.from >= 0 && range.from < range.to && range.to <= document.length),
  };
}

function clampOffset(value: number, docLength: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(0, Math.trunc(value)), docLength);
}

export function normalizeSavedSqlEditorSelection(selection: SavedSqlEditorSelection | undefined, docLength: number): SavedSqlEditorSelection {
  const primary: SavedSqlEditorSelection = {
    anchor: clampOffset(selection?.anchor ?? selection?.head ?? 0, docLength),
    head: clampOffset(selection?.head ?? selection?.anchor ?? 0, docLength),
  };
  if (selection?.automaticSearch === true) primary.automaticSearch = true;
  const ranges = selection?.ranges;
  const mainIndex = selection?.mainIndex;
  if (!Array.isArray(ranges) || ranges.length < 2 || mainIndex === undefined || !Number.isInteger(mainIndex) || mainIndex < 0 || mainIndex >= ranges.length) return primary;

  // CodeMirror stores sorted, non-overlapping ranges. Never merge malformed
  // persisted offsets into a larger selection or silently change its owner.
  const main = ranges[mainIndex];
  if (main?.anchor !== primary.anchor || main.head !== primary.head) return primary;
  let previousEnd = -1;
  for (const range of ranges) {
    if (!range || !Number.isInteger(range.anchor) || !Number.isInteger(range.head)) return primary;
    const from = Math.min(range.anchor, range.head);
    const to = Math.max(range.anchor, range.head);
    // A caret can precede a non-empty range starting at the same offset.
    if (from < 0 || to > docLength || from < previousEnd || (from === previousEnd && from === to)) return primary;
    previousEnd = to;
  }
  return { ...primary, ranges: ranges.map(({ anchor, head }) => ({ anchor, head })), mainIndex };
}

function normalizeViewport(viewport: SavedSqlEditorViewport | undefined): SavedSqlEditorViewport | undefined {
  if (!viewport) return undefined;
  return {
    scrollTop: Math.max(0, Number.isFinite(viewport.scrollTop) ? viewport.scrollTop : 0),
    scrollLeft: Math.max(0, Number.isFinite(viewport.scrollLeft) ? viewport.scrollLeft : 0),
  };
}

function findClosestOccurrence(text: string, query: string, target: number): number | null {
  if (!query) return null;
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(query, from);
    if (index < 0) break;
    const distance = Math.abs(index - target);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
    from = index + 1;
  }
  return best;
}

function restoredHeadFromAnchor(position: SavedSqlEditorPosition, sql: string): number {
  const targetHead = clampOffset(position.anchor.head, sql.length);
  const before = position.anchor.before;
  const after = position.anchor.after;
  const combined = `${before}${after}`;
  if (combined) {
    const combinedIndex = findClosestOccurrence(sql, combined, Math.max(0, targetHead - before.length));
    if (combinedIndex !== null) return clampOffset(combinedIndex + before.length, sql.length);
  }

  const beforeIndex = findClosestOccurrence(sql, before, Math.max(0, targetHead - before.length));
  if (beforeIndex !== null) return clampOffset(beforeIndex + before.length, sql.length);

  const afterIndex = findClosestOccurrence(sql, after, targetHead);
  if (afterIndex !== null) return clampOffset(afterIndex, sql.length);

  return targetHead;
}

function normalizeSavedPositions(value: unknown): SavedSqlEditorPosition[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is SavedSqlEditorPosition => {
    return (
      !!item &&
      typeof item === "object" &&
      typeof item.savedSqlId === "string" &&
      !!item.selection &&
      typeof item.selection.anchor === "number" &&
      typeof item.selection.head === "number" &&
      !!item.anchor &&
      typeof item.anchor.before === "string" &&
      typeof item.anchor.after === "string" &&
      typeof item.anchor.head === "number" &&
      typeof item.anchor.docLength === "number" &&
      typeof item.updatedAt === "number"
    );
  });
}

function parseLegacySavedPositions(): SavedSqlEditorPosition[] {
  const raw = safeLocalStorageGet(SAVED_SQL_EDITOR_POSITIONS_STORAGE_KEY);
  if (!raw) return [];
  try {
    return normalizeSavedPositions(JSON.parse(raw));
  } catch {
    return [];
  }
}

let savedPositions: SavedSqlEditorPosition[] = [];
let savedPositionsLoaded = false;
let savedPositionsInitPromise: Promise<void> | undefined;
let savedPositionsRefreshPromise: Promise<void> | undefined;
let savedPositionsWrite = Promise.resolve();

export async function initSavedSqlEditorPositions() {
  if (savedPositionsLoaded) return;
  if (savedPositionsInitPromise) return savedPositionsInitPromise;

  savedPositionsInitPromise = (async () => {
    const storedValue = await api.loadSavedSqlEditorPositions().catch(() => null);
    if (Array.isArray(storedValue)) {
      savedPositions = normalizeSavedPositions(storedValue);
      return;
    }

    const legacy = parseLegacySavedPositions();
    if (legacy.length > 0) {
      savedPositions = legacy;
      try {
        await api.saveSavedSqlEditorPositions({ type: "initialize", positions: trimSavedPositions(legacy) });
        // Remove the synchronous startup payload only after the async store
        // accepts the migrated positions.
        safeLocalStorageRemove(SAVED_SQL_EDITOR_POSITIONS_STORAGE_KEY);
      } catch {
        /* keep legacy values for a later migration attempt */
      }
    }
  })().finally(() => {
    savedPositionsLoaded = true;
    savedPositionsInitPromise = undefined;
  });

  return savedPositionsInitPromise;
}

export async function refreshSavedSqlEditorPositions() {
  if (!savedPositionsLoaded) return initSavedSqlEditorPositions();
  if (savedPositionsRefreshPromise) return savedPositionsRefreshPromise;

  const localWrites = savedPositionsWrite;
  savedPositionsRefreshPromise = (async () => {
    try {
      await localWrites;
      const stored = await api.loadSavedSqlEditorPositions();
      // A user edit made while the read was in flight already updated the local cache.
      if (localWrites === savedPositionsWrite && Array.isArray(stored)) savedPositions = normalizeSavedPositions(stored);
    } catch {
      // A temporary read failure must not clear the last positions we saw.
    }
  })().finally(() => {
    savedPositionsRefreshPromise = undefined;
  });
  return savedPositionsRefreshPromise;
}

function trimSavedPositions(positions: SavedSqlEditorPosition[]) {
  return [...positions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SAVED_SQL_EDITOR_POSITIONS);
}

export function applySavedSqlEditorPositionsUpdate(current: unknown, update: SavedSqlEditorPositionsUpdate): SavedSqlEditorPosition[] {
  if (update.type === "initialize") {
    return trimSavedPositions(Array.isArray(current) ? normalizeSavedPositions(current) : update.positions);
  }
  const id = update.type === "save" ? update.position.savedSqlId : update.savedSqlId;
  const next = normalizeSavedPositions(current).filter((position) => position.savedSqlId !== id);
  if (update.type === "save") next.unshift(update.position);
  return trimSavedPositions(next);
}

export function reconcileSavedSqlEditorPositions(stored: unknown, fallback: unknown, pending: unknown[]): SavedSqlEditorPosition[] | null {
  let positions: SavedSqlEditorPosition[] | null = null;
  if (Array.isArray(stored) || Array.isArray(fallback)) {
    const byId = new Map(normalizeSavedPositions(stored).map((position) => [position.savedSqlId, position]));
    // Older versions wrote fallback snapshots. They may cover only some files.
    for (const position of normalizeSavedPositions(fallback)) {
      const previous = byId.get(position.savedSqlId);
      if (!previous || previous.updatedAt < position.updatedAt) byId.set(position.savedSqlId, position);
    }
    positions = trimSavedPositions([...byId.values()]);
  }
  for (const update of pending) {
    if (!update || typeof update !== "object" || !("type" in update)) continue;
    if (update.type === "initialize" && "positions" in update && Array.isArray(update.positions)) {
      positions = applySavedSqlEditorPositionsUpdate(positions, { type: "initialize", positions: normalizeSavedPositions(update.positions) });
    } else if (update.type === "save" && "position" in update) {
      const [position] = normalizeSavedPositions([update.position]);
      if (position) positions = applySavedSqlEditorPositionsUpdate(positions, { type: "save", position });
    } else if (update.type === "remove" && "savedSqlId" in update && typeof update.savedSqlId === "string") {
      positions = applySavedSqlEditorPositionsUpdate(positions, { type: "remove", savedSqlId: update.savedSqlId });
    }
  }
  return positions;
}

function writeSavedPosition(update: SavedSqlEditorPositionsUpdate) {
  savedPositions = applySavedSqlEditorPositionsUpdate(savedPositions, update);
  savedPositionsWrite = savedPositionsWrite.then(() => api.saveSavedSqlEditorPositions(update)).catch(() => {});
  return savedPositionsWrite;
}

export function createSavedSqlEditorPosition(input: { savedSqlId: string; sql: string; selection?: SavedSqlEditorSelection; viewport?: SavedSqlEditorViewport; folds?: SavedSqlEditorFoldSnapshot; now?: number }): SavedSqlEditorPosition {
  const document = savedSqlFoldDocument(input.sql);
  const selection = normalizeSavedSqlEditorSelection(input.selection, document.length);
  const head = selection.head;
  return {
    savedSqlId: input.savedSqlId,
    selection,
    ...(selection.ranges ? { selectionDocumentFingerprint: sqlTextFingerprint(document) } : {}),
    viewport: normalizeViewport(input.viewport),
    folds: restoreSavedSqlEditorFoldSnapshot(input.folds, input.sql),
    anchor: {
      before: document.slice(Math.max(0, head - ANCHOR_CONTEXT_CHARS), head),
      after: document.slice(head, Math.min(document.length, head + ANCHOR_CONTEXT_CHARS)),
      head,
      docLength: document.length,
    },
    updatedAt: input.now ?? Date.now(),
  };
}

export function saveSavedSqlEditorPosition(position: SavedSqlEditorPosition) {
  return writeSavedPosition({ type: "save", position });
}

export function flushSavedSqlEditorPositions() {
  return savedPositionsWrite;
}

export function restoreSavedSqlEditorPosition(savedSqlId: string, sql: string): { selection?: SavedSqlEditorSelection; viewport?: SavedSqlEditorViewport; folds?: SavedSqlEditorFoldSnapshot } {
  const position = savedPositions.find((item) => item.savedSqlId === savedSqlId);
  if (!position) return {};

  const document = savedSqlFoldDocument(sql);
  const restoredHead = restoredHeadFromAnchor(position, document);
  const originalSelection = normalizeSavedSqlEditorSelection(position.selection, position.anchor.docLength);
  const anchorOffsetFromHead = originalSelection.anchor - originalSelection.head;
  const canReuseViewport = document.length === position.anchor.docLength && restoredHead === originalSelection.head;
  const canRestoreRanges = originalSelection.ranges && canReuseViewport && position.selectionDocumentFingerprint === sqlTextFingerprint(document);
  const relocated: SavedSqlEditorSelection = { anchor: clampOffset(restoredHead + anchorOffsetFromHead, document.length), head: restoredHead };
  if (originalSelection.automaticSearch) relocated.automaticSearch = true;
  return {
    folds: restoreSavedSqlEditorFoldSnapshot(position.folds, sql),
    selection: canRestoreRanges ? originalSelection : relocated,
    viewport: canReuseViewport ? normalizeViewport(position.viewport) : undefined,
  };
}

export function forgetSavedSqlEditorPosition(savedSqlId: string) {
  return writeSavedPosition({ type: "remove", savedSqlId });
}

export function __resetSavedSqlEditorPositionsForTests(positions: SavedSqlEditorPosition[] = []) {
  savedPositions = trimSavedPositions(positions);
  savedPositionsLoaded = true;
  savedPositionsInitPromise = undefined;
  savedPositionsRefreshPromise = undefined;
}
