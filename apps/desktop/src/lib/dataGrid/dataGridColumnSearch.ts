export type DataGridSearchTarget = "data" | "columns";

export interface DataGridColumnSearchCandidate {
  actualIndex: number;
  visibleIndex: number;
  name: string;
  rawName?: string;
  sourceName?: string;
  comment?: string;
}

export type DataGridColumnSearchMatchKind = "name" | "source" | "comment";

export interface DataGridColumnSearchMatch {
  actualIndex: number;
  visibleIndex: number;
  matchKind: DataGridColumnSearchMatchKind;
}

export interface BuildVisibleColumnSearchCandidatesOptions {
  columns: readonly string[];
  displayColumnNames?: readonly string[];
  visibleColumnIndexes: readonly number[];
  sourceColumns?: readonly (string | undefined)[];
  columnComments?: readonly (string | undefined)[];
}

export function buildVisibleColumnSearchCandidates(options: BuildVisibleColumnSearchCandidatesOptions): DataGridColumnSearchCandidate[] {
  const candidates: DataGridColumnSearchCandidate[] = [];
  for (let visibleIndex = 0; visibleIndex < options.visibleColumnIndexes.length; visibleIndex++) {
    const actualIndex = options.visibleColumnIndexes[visibleIndex];
    const rawName = options.columns[actualIndex];
    if (rawName === undefined) continue;
    const displayName = options.displayColumnNames?.[actualIndex] ?? rawName;
    const sourceName = options.sourceColumns?.[actualIndex]?.trim() || undefined;
    const comment = options.columnComments?.[actualIndex]?.trim() || undefined;
    candidates.push({
      actualIndex,
      visibleIndex,
      name: displayName,
      ...(rawName !== displayName ? { rawName } : {}),
      ...(sourceName ? { sourceName } : {}),
      ...(comment ? { comment } : {}),
    });
  }
  return candidates;
}

/**
 * Matches visible grid columns against a search query.
 * Direct column-name hits come first in left-to-right visual order, followed by
 * source-column alias and comment hits (also left-to-right) so navigating with
 * Enter always visits direct name matches before secondary metadata matches.
 */
export function findMatchingGridColumns(candidates: readonly DataGridColumnSearchCandidate[], rawQuery: string, options: { caseSensitive?: boolean } = {}): DataGridColumnSearchMatch[] {
  const caseSensitive = !!options.caseSensitive;
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  const includes = (value: string | undefined): boolean => {
    if (!value) return false;
    return (caseSensitive ? value : value.toLowerCase()).includes(needle);
  };

  const nameMatches: DataGridColumnSearchMatch[] = [];
  const secondaryMatches: DataGridColumnSearchMatch[] = [];

  for (const candidate of candidates) {
    if (includes(candidate.name) || includes(candidate.rawName)) {
      nameMatches.push({
        actualIndex: candidate.actualIndex,
        visibleIndex: candidate.visibleIndex,
        matchKind: "name",
      });
      continue;
    }
    if (includes(candidate.sourceName)) {
      secondaryMatches.push({
        actualIndex: candidate.actualIndex,
        visibleIndex: candidate.visibleIndex,
        matchKind: "source",
      });
      continue;
    }
    if (includes(candidate.comment)) {
      secondaryMatches.push({
        actualIndex: candidate.actualIndex,
        visibleIndex: candidate.visibleIndex,
        matchKind: "comment",
      });
    }
  }

  return [...nameMatches, ...secondaryMatches];
}

export interface ComputeColumnSearchScrollLeftOptions {
  visibleColIdx: number;
  frozenColumnCount: number;
  colLeft: number;
  colWidth: number;
  pinnedLeftWidth: number;
  currentScrollLeft: number;
  viewportWidth: number;
  scrollWidth?: number;
}

/**
 * Computes the horizontal scrollLeft needed to reveal a matched column cleanly.
 * Returns `null` when the column is frozen or already completely visible in the
 * unfrozen viewport; otherwise centers the column inside the unfrozen area so
 * it stays clear of both frozen columns on the left and the floating Find bar
 * on the top-right.
 */
export function computeColumnSearchScrollLeft(options: ComputeColumnSearchScrollLeftOptions): number | null {
  if (options.visibleColIdx < options.frozenColumnCount) return null;

  const colLeft = options.colLeft;
  const colWidth = Math.max(0, options.colWidth);
  const colRight = colLeft + colWidth;
  const pinnedLeftWidth = Math.max(0, options.pinnedLeftWidth);

  if (options.viewportWidth <= 0) {
    const target = Math.max(0, colLeft - pinnedLeftWidth);
    return target === options.currentScrollLeft ? null : target;
  }

  const viewportLeft = options.currentScrollLeft + pinnedLeftWidth;
  const viewportRight = options.currentScrollLeft + options.viewportWidth;
  if (colLeft >= viewportLeft && colRight <= viewportRight) return null;

  const unfrozenWidth = Math.max(0, options.viewportWidth - pinnedLeftWidth);
  const desired = colLeft - pinnedLeftWidth - Math.max(0, (unfrozenWidth - colWidth) / 2);
  const maxScrollLeft = options.scrollWidth !== undefined && options.scrollWidth > 0 ? Math.max(0, options.scrollWidth - options.viewportWidth) : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(desired, maxScrollLeft));
}
