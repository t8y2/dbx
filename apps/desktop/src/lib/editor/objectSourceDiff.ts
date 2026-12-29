import type { ConnectionConfig, QueryTab } from "@/types/database";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { diffLines, type Change } from "diff";

export const OBJECT_SOURCE_DIFF_MAX_CHARS = 400_000;
export const OBJECT_SOURCE_DIFF_MAX_LINES = 20_000;

export interface ObjectSourceLineMarker {
  kind?: "added" | "modified";
  hasDeletedAbove?: boolean;
  hasDeletedBelow?: boolean;
}

export interface ObjectSourceLineDiffSummary {
  added: number;
  modified: number;
  deleted: number;
}

export interface ObjectSourceLineDiffResult {
  skipped: boolean;
  hasChanges: boolean;
  markers: Map<number, ObjectSourceLineMarker>;
  summary: ObjectSourceLineDiffSummary;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function countLines(value: string): number {
  let count = 1;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function linesFromChange(change: Change): string[] {
  if (!change.value) return [];
  const lines = change.value.split("\n");
  if (change.value.endsWith("\n")) lines.pop();
  return lines;
}

function setMarker(markers: Map<number, ObjectSourceLineMarker>, lineNumber: number, patch: Partial<ObjectSourceLineMarker>) {
  const existing = markers.get(lineNumber) ?? {};
  markers.set(lineNumber, { ...existing, ...patch });
}

/**
 * Computes 1-based line markers for the current object source relative to its loaded/saved baseline.
 * Degrades cleanly for oversized documents so the editor never blocks typing or displays inaccurate markers.
 */
export function computeObjectSourceLineDiff(baseline: string | undefined, current: string): ObjectSourceLineDiffResult {
  const emptySummary: ObjectSourceLineDiffSummary = { added: 0, modified: 0, deleted: 0 };
  if (baseline === undefined) {
    return { skipped: false, hasChanges: false, markers: new Map(), summary: emptySummary };
  }
  const normalizedBefore = normalizeLineEndings(baseline);
  const normalizedAfter = normalizeLineEndings(current);
  if (normalizedBefore === normalizedAfter) {
    return { skipped: false, hasChanges: false, markers: new Map(), summary: emptySummary };
  }
  if (normalizedBefore.length + normalizedAfter.length > OBJECT_SOURCE_DIFF_MAX_CHARS || countLines(normalizedBefore) + countLines(normalizedAfter) > OBJECT_SOURCE_DIFF_MAX_LINES) {
    return { skipped: true, hasChanges: true, markers: new Map(), summary: emptySummary };
  }

  const changes = diffLines(normalizedBefore, normalizedAfter);
  const markers = new Map<number, ObjectSourceLineMarker>();
  const summary: ObjectSourceLineDiffSummary = { added: 0, modified: 0, deleted: 0 };
  const totalCurrentLines = Math.max(1, countLines(normalizedAfter));
  let currentLine = 1;

  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]!;
    if (!change.added && !change.removed) {
      currentLine += linesFromChange(change).length;
      continue;
    }

    if (change.removed) {
      const removedLines = linesFromChange(change);
      const next = changes[index + 1];
      if (next?.added) {
        const addedLines = linesFromChange(next);
        const modifiedCount = Math.min(removedLines.length, addedLines.length);
        for (let offset = 0; offset < modifiedCount; offset += 1) {
          setMarker(markers, currentLine + offset, { kind: "modified" });
        }
        summary.modified += modifiedCount;

        const extraAdded = addedLines.length - modifiedCount;
        for (let offset = 0; offset < extraAdded; offset += 1) {
          setMarker(markers, currentLine + modifiedCount + offset, { kind: "added" });
        }
        summary.added += extraAdded;

        const extraRemoved = removedLines.length - modifiedCount;
        if (extraRemoved > 0) {
          summary.deleted += extraRemoved;
          const anchorLine = Math.min(totalCurrentLines, Math.max(1, currentLine + modifiedCount - 1));
          setMarker(markers, anchorLine, { hasDeletedBelow: true });
        }

        currentLine += addedLines.length;
        index += 1;
        continue;
      }

      summary.deleted += removedLines.length;
      if (currentLine <= totalCurrentLines) {
        setMarker(markers, currentLine, { hasDeletedAbove: true });
      } else {
        setMarker(markers, totalCurrentLines, { hasDeletedBelow: true });
      }
      continue;
    }

    const addedLines = linesFromChange(change);
    for (let offset = 0; offset < addedLines.length; offset += 1) {
      setMarker(markers, currentLine + offset, { kind: "added" });
    }
    summary.added += addedLines.length;
    currentLine += addedLines.length;
  }

  return {
    skipped: false,
    hasChanges: summary.added > 0 || summary.modified > 0 || summary.deleted > 0,
    markers,
    summary,
  };
}

export function shouldConfirmObjectSourceSave(tab: { objectSource?: { draft?: boolean; objectType?: string } | null; sql: string; originalSql?: string }): boolean {
  if (!tab.objectSource || tab.objectSource.draft) return false;
  if (tab.originalSql === undefined) return false;
  return normalizeLineEndings(tab.sql) !== normalizeLineEndings(tab.originalSql);
}

/** A confirmation covers only the source, baseline and target shown when it opened. */
export function captureObjectSourceSavePreview(tab: QueryTab, connection: ConnectionConfig) {
  const { objectSource, connectionId, database, schema, catalog, sql, originalSql } = tab;
  if (!objectSource) return () => false;
  const fingerprint = connectionConfigFingerprint(connection);
  const { schema: owner, name, objectType, signature, draft } = objectSource;
  return (current: ConnectionConfig | undefined) =>
    !!current &&
    tab.connectionId === connectionId &&
    connectionConfigFingerprint(current) === fingerprint &&
    tab.database === database &&
    tab.schema === schema &&
    tab.catalog === catalog &&
    tab.objectSource === objectSource &&
    objectSource.schema === owner &&
    objectSource.name === name &&
    objectSource.objectType === objectType &&
    objectSource.signature === signature &&
    objectSource.draft === draft &&
    tab.sql === sql &&
    tab.originalSql === originalSql;
}
