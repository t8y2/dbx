import { diffLines } from "diff";

/**
 * How one line of the current document relates to the baseline it was loaded
 * from.
 *
 * `added` lines have no counterpart in the baseline, `modified` lines replaced
 * one, and `removed` marks the line that now sits where baseline lines were
 * deleted — a deletion has no line of its own to attach to in the current
 * document, so the marker is anchored on its neighbour instead of being
 * dropped. Without that anchor the summary would report deletions that the
 * editor shows no trace of.
 */
export type SourceChangeKind = "added" | "modified" | "removed";

export interface SourceChangeLine {
  /** 1-based line number in the current document. */
  line: number;
  kind: SourceChangeKind;
}

export interface SourceChangeSummary {
  /** Current lines carrying an "added" marker. */
  added: number;
  /** Current lines carrying a "modified" marker. */
  modified: number;
  /** Baseline lines with no replacement; shown as a marker on the neighbouring line. */
  removed: number;
}

export interface SourceChangeSet {
  lines: SourceChangeLine[];
  summary: SourceChangeSummary;
  /** First marked line, for revealing the preview. Undefined when nothing changed. */
  firstChangedLine?: number;
  /** Set when the document is too large to diff; the editor then shows no markers. */
  skipped: boolean;
}

/**
 * A whole source file is diffed on every keystroke, so the budget is what keeps
 * typing responsive on a large package body. Above it the markers are dropped
 * entirely rather than approximated: a wrong "modified" stripe on an unchanged
 * line is worse than no stripe, because the markers are what the operator reads
 * before committing a DDL change.
 */
export const SOURCE_CHANGE_MAX_CHARACTERS = 400_000;
export const SOURCE_CHANGE_MAX_LINES = 20_000;

const EMPTY_SUMMARY: SourceChangeSummary = { added: 0, modified: 0, removed: 0 };

/** A line already carrying a stronger marker keeps it. */
const KIND_PRECEDENCE: Record<SourceChangeKind, number> = { modified: 3, added: 2, removed: 1 };

/**
 * Similarity gate used only by the bounded window fallback. The full alignment
 * needs no threshold: pairing two lines costs `1 - similarity`, while deleting
 * and inserting costs 2, so unrelated lines are only ever paired when there is
 * nothing better — which is exactly the "one line replaced by another" case.
 */
const WINDOW_PAIR_SIMILARITY_THRESHOLD = 0.3;
/** Alignments wider than this fall back to a local window, as schema diff does. */
const ALIGN_WINDOW = 3;
const MAX_ALIGNMENT_CELLS = 10_000;

const ALIGN_DELETE = 1;
const ALIGN_INSERT = 2;
const ALIGN_MODIFY = 3;

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function countLines(value: string): number {
  let lines = 1;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) lines += 1;
  }
  return lines;
}

function linesFromChange(value: string): string[] {
  if (!value) return [];
  const lines = value.split("\n");
  if (value.endsWith("\n")) lines.pop();
  return lines;
}

function levenshteinDistance(a: string, b: string): number {
  let previous = Array.from({ length: a.length + 1 }, (_, index) => index);
  for (let i = 1; i <= b.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= a.length; j += 1) {
      current[j] = b.charAt(i - 1) === a.charAt(j - 1) ? previous[j - 1] : Math.min(previous[j - 1] + 1, current[j - 1] + 1, previous[j] + 1);
    }
    previous = current;
  }
  return previous[a.length];
}

function lineSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const longer = a.length > b.length ? a : b;
  if (longer.length === 0) return 1;
  return (longer.length - levenshteinDistance(a, b)) / longer.length;
}

type AlignedLine = { type: "modify" | "delete" | "insert"; removedIndex: number; addedIndex: number };

/**
 * Pairs a removed run with an added run by content instead of by position.
 *
 * Position matching mislabels the common edit "insert a line, then edit the
 * line that followed it": the inserted line takes the removed line's slot and
 * is reported as modified, while the genuinely edited line is reported as
 * added — exactly inverted from what the user did. A minimum-cost alignment
 * (delete = 1, insert = 1, modify = 1 - similarity, modify forbidden below the
 * threshold) pairs lines that actually resemble each other and leaves the rest
 * as pure insertions/deletions.
 */
function alignChangedRun(removedLines: string[], addedLines: string[]): AlignedLine[] {
  const removedCount = removedLines.length;
  const addedCount = addedLines.length;
  if (removedCount === 0) return addedLines.map((_, addedIndex) => ({ type: "insert" as const, removedIndex: -1, addedIndex }));
  if (addedCount === 0) return removedLines.map((_, removedIndex) => ({ type: "delete" as const, removedIndex, addedIndex: -1 }));
  if (removedCount * addedCount > MAX_ALIGNMENT_CELLS) return alignChangedRunWithinWindow(removedLines, addedLines);

  // Cost suffix table: cost[r][a] is the cheapest way to turn the remaining
  // removed lines into the remaining added lines.
  const directions = new Uint8Array(removedCount * addedCount);
  let nextCosts = new Float64Array(addedCount + 1);
  for (let a = addedCount - 1; a >= 0; a -= 1) nextCosts[a] = nextCosts[a + 1] + 1;

  for (let r = removedCount - 1; r >= 0; r -= 1) {
    const currentCosts = new Float64Array(addedCount + 1);
    currentCosts[addedCount] = nextCosts[addedCount] + 1;
    for (let a = addedCount - 1; a >= 0; a -= 1) {
      let bestCost = nextCosts[a] + 1;
      let direction = ALIGN_DELETE;
      const insertCost = currentCosts[a + 1] + 1;
      if (insertCost < bestCost) {
        bestCost = insertCost;
        direction = ALIGN_INSERT;
      }
      const similarity = lineSimilarity(removedLines[r], addedLines[a]);
      const modifyCost = nextCosts[a + 1] + (1 - similarity);
      if (modifyCost <= bestCost) {
        bestCost = modifyCost;
        direction = ALIGN_MODIFY;
      }
      currentCosts[a] = bestCost;
      directions[r * addedCount + a] = direction;
    }
    nextCosts = currentCosts;
  }

  const aligned: AlignedLine[] = [];
  let r = 0;
  let a = 0;
  while (r < removedCount || a < addedCount) {
    if (r >= removedCount) {
      aligned.push({ type: "insert", removedIndex: -1, addedIndex: a });
      a += 1;
    } else if (a >= addedCount) {
      aligned.push({ type: "delete", removedIndex: r, addedIndex: -1 });
      r += 1;
    } else if (directions[r * addedCount + a] === ALIGN_MODIFY) {
      aligned.push({ type: "modify", removedIndex: r, addedIndex: a });
      r += 1;
      a += 1;
    } else if (directions[r * addedCount + a] === ALIGN_INSERT) {
      aligned.push({ type: "insert", removedIndex: -1, addedIndex: a });
      a += 1;
    } else {
      aligned.push({ type: "delete", removedIndex: r, addedIndex: -1 });
      r += 1;
    }
  }
  return aligned;
}

/** Bounded fallback for very large changed runs: pair only within a small window. */
function alignChangedRunWithinWindow(removedLines: string[], addedLines: string[]): AlignedLine[] {
  const aligned: AlignedLine[] = [];
  let r = 0;
  let a = 0;
  while (r < removedLines.length && a < addedLines.length) {
    let bestR = -1;
    let bestA = -1;
    let bestSimilarity = -1;
    for (let ri = r; ri < Math.min(r + ALIGN_WINDOW, removedLines.length); ri += 1) {
      for (let ai = a; ai < Math.min(a + ALIGN_WINDOW, addedLines.length); ai += 1) {
        const similarity = lineSimilarity(removedLines[ri], addedLines[ai]);
        if (similarity >= WINDOW_PAIR_SIMILARITY_THRESHOLD && similarity > bestSimilarity) {
          bestSimilarity = similarity;
          bestR = ri;
          bestA = ai;
        }
      }
    }
    if (bestR < 0 || bestA < 0) {
      aligned.push({ type: "delete", removedIndex: r, addedIndex: -1 });
      aligned.push({ type: "insert", removedIndex: -1, addedIndex: a });
      r += 1;
      a += 1;
      continue;
    }
    while (r < bestR) aligned.push({ type: "delete", removedIndex: r++, addedIndex: -1 });
    while (a < bestA) aligned.push({ type: "insert", removedIndex: -1, addedIndex: a++ });
    aligned.push({ type: "modify", removedIndex: r, addedIndex: a });
    r += 1;
    a += 1;
  }
  while (r < removedLines.length) aligned.push({ type: "delete", removedIndex: r++, addedIndex: -1 });
  while (a < addedLines.length) aligned.push({ type: "insert", removedIndex: -1, addedIndex: a++ });
  return aligned;
}

export function sourceChangeSummaryIsEmpty(summary: SourceChangeSummary): boolean {
  return summary.added === 0 && summary.modified === 0 && summary.removed === 0;
}

/**
 * Diffs the baseline against the current text and reports which *current* lines
 * changed. Only current-document line numbers are produced: the markers live in
 * the editor the user is typing in, and the baseline is a read-only reference.
 *
 * `diffLines` emits equal/removed/added runs. A removed run followed by an added
 * run is a block replacement; pairing the two line by line is what separates
 * "modified" (an in-place edit) from "added" (new lines), which is the
 * distinction the green/ochre markers carry.
 */
export function buildSourceChangeSet(baseline: string, current: string): SourceChangeSet {
  const before = normalizeLineEndings(baseline);
  const after = normalizeLineEndings(current);
  if (before.length + after.length > SOURCE_CHANGE_MAX_CHARACTERS || countLines(before) + countLines(after) > SOURCE_CHANGE_MAX_LINES) {
    return { lines: [], summary: EMPTY_SUMMARY, skipped: true };
  }
  if (before === after) return { lines: [], summary: EMPTY_SUMMARY, skipped: false };

  const changes = diffLines(before, after, { newlineIsToken: false });
  const byLine = new Map<number, SourceChangeKind>();
  const totalLines = countLines(after);
  let added = 0;
  let modified = 0;
  let removed = 0;
  let currentLine = 1;
  let index = 0;

  function mark(line: number, kind: SourceChangeKind) {
    const clamped = Math.min(Math.max(line, 1), totalLines);
    const existing = byLine.get(clamped);
    if (existing && KIND_PRECEDENCE[existing] >= KIND_PRECEDENCE[kind]) return;
    byLine.set(clamped, kind);
  }

  while (index < changes.length) {
    const change = changes[index];
    if (!change.added && !change.removed) {
      currentLine += linesFromChange(change.value).length;
      index += 1;
      continue;
    }
    // Collect the whole replacement block: one removed run and one added run,
    // in either order, before the next equal run.
    const removedLines: string[] = [];
    const addedLines: string[] = [];
    while (index < changes.length && (changes[index].added || changes[index].removed)) {
      const changedLines = linesFromChange(changes[index].value);
      if (changes[index].removed) removedLines.push(...changedLines);
      else addedLines.push(...changedLines);
      index += 1;
    }
    // Deletions with no replacement line are anchored on the line that took
    // their place; at end of document that is the last line.
    const aligned = alignChangedRun(removedLines, addedLines);
    let anchored = false;
    for (const item of aligned) {
      if (item.type === "modify") {
        // `diffLines` sometimes splits a common line into a removed+added pair
        // when the same text occurs twice; an exact match is unchanged, not edited.
        if (removedLines[item.removedIndex] !== addedLines[item.addedIndex]) {
          mark(currentLine, "modified");
          modified += 1;
        }
        currentLine += 1;
      } else if (item.type === "insert") {
        mark(currentLine, "added");
        added += 1;
        currentLine += 1;
      } else {
        removed += 1;
        if (!anchored) {
          // Several adjacent deletions describe one gap; one marker is enough.
          mark(currentLine, "removed");
          anchored = true;
        }
      }
    }
  }

  const lines = [...byLine.entries()].map(([line, kind]) => ({ line, kind })).sort((left, right) => left.line - right.line);
  return {
    lines,
    summary: { added, modified, removed },
    firstChangedLine: lines.length > 0 ? lines[0].line : undefined,
    skipped: false,
  };
}
