import { Change, type MergeView } from "@codemirror/merge";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import { diffArrays, diffChars } from "diff";

/** Wall-clock budget for one diff call; when exceeded the positional fallback keeps the editor responsive. */
export const CLIPBOARD_COMPARE_DIFF_TIMEOUT_MS = 1_000;
/** Budget for the display-only whitespace-insensitive diff that re-runs on every edit. */
export const CLIPBOARD_COMPARE_DISPLAY_DIFF_TIMEOUT_MS = 100;
/** Character spans longer than this are marked as one change instead of running a per-character diff. */
export const CLIPBOARD_COMPARE_MAX_CHAR_DIFF_LINE_LENGTH = 4_000;
/** Edit-distance cap for one character diff, so a long changed line cannot stall the main thread. */
export const CLIPBOARD_COMPARE_MAX_CHAR_EDIT_DISTANCE = 400;
/**
 * Edit-distance cap for the line-array diff. Myers' diff costs roughly the
 * square of the edit distance, so an unbounded diff of two documents whose
 * lines all differ (e.g. a whole file re-indented) would block for hundreds
 * of milliseconds on every keystroke. Past this cap the O(n) positional
 * fallback takes over.
 */
export const CLIPBOARD_COMPARE_MAX_LINE_EDIT_DISTANCE = 600;
/**
 * Approximate work cap per character diff: the edit-distance allowance is
 * reduced as the differing middle grows (`work / middleLength`), so a long,
 * heavily changed line degrades to one whole-middle change instead of
 * exploring hundreds of edit lengths. Typical short SQL lines keep the full
 * {@link CLIPBOARD_COMPARE_MAX_CHAR_EDIT_DISTANCE}.
 */
const CLIPBOARD_COMPARE_CHAR_DIFF_WORK = 8_000;

export interface ClipboardCompareDiffOptions {
  /** Pair lines by trimmed content and exclude leading/trailing whitespace from the reported changes. */
  ignoreWhitespace?: boolean;
  /** Overrides {@link CLIPBOARD_COMPARE_DIFF_TIMEOUT_MS}; mainly for tests. */
  timeoutMs?: number;
}

interface DiffLine {
  /** Start of the line content. */
  start: number;
  /** End of the line content (before the line break). */
  contentEnd: number;
  /** Start of the next line (one past the line break), or the end of the text. */
  next: number;
}

function toDiffLines(text: string): DiffLine[] {
  if (text.length === 0) return [];
  const lines: DiffLine[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    const contentEnd = newline === -1 ? text.length : newline;
    lines.push({ start, contentEnd, next: newline === -1 ? text.length : newline + 1 });
    if (newline === -1) break;
    start = newline + 1;
  }
  return lines;
}

/**
 * Lines used for pairing. In ignore-whitespace mode a trailing line break is
 * invisible (matching `diffLines(..., { ignoreWhitespace: true })`, which pops
 * the synthetic empty token after a trailing break), so the empty line after
 * a final newline is dropped.
 */
function toPairingLines(text: string, ignoreWhitespace: boolean): DiffLine[] {
  const lines = toDiffLines(text);
  if (ignoreWhitespace && text.endsWith("\n") && lines.length > 0) return lines.slice(0, -1);
  return lines;
}

/**
 * Identity of a line for line pairing.
 *
 * `diffArrays` compares these keys so equal lines keep their identity, which
 * `diffLines` would lose by collapsing whole runs of equal lines. Exact mode
 * includes the line break in the key so a missing final break still shows up
 * as a change. Ignore-whitespace mode trims the whole line (including the
 * break), matching `diffLines(..., { ignoreWhitespace: true })`.
 */
function lineKey(text: string, line: DiffLine, ignoreWhitespace: boolean): string {
  const content = text.slice(line.start, line.contentEnd);
  if (ignoreWhitespace) return content.trim();
  return line.next > line.contentEnd ? `${content}\n` : content;
}

/** Line content with leading/trailing whitespace excluded, matching `diffLines(..., { ignoreWhitespace: true })`. */
function trimmedBodySpan(text: string, line: DiffLine): { start: number; end: number } {
  let start = line.start;
  let end = line.contentEnd;
  while (start < end && /\s/.test(text[start])) start += 1;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  return { start, end };
}

/**
 * Emit the character-level differences between two aligned spans, leaving the
 * common prefix and suffix untouched so the merge view's underlines only cover
 * changed characters.
 *
 * Every character diff shares the caller's deadline and an edit-distance cap:
 * when either budget runs out the whole differing middle becomes one change,
 * which is coarse but keeps the result complete and monotonic.
 */
function emitMiddleDiff(aStart: number, bStart: number, aText: string, bText: string, deadline: number, out: Change[]): void {
  if (aText === bText) return;
  let prefix = 0;
  const maxPrefix = Math.min(aText.length, bText.length);
  while (prefix < maxPrefix && aText.charCodeAt(prefix) === bText.charCodeAt(prefix)) prefix += 1;
  let suffix = 0;
  const maxSuffix = maxPrefix - prefix;
  while (suffix < maxSuffix && aText.charCodeAt(aText.length - 1 - suffix) === bText.charCodeAt(bText.length - 1 - suffix)) suffix += 1;

  const middleA = aText.slice(prefix, aText.length - suffix);
  const middleB = bText.slice(prefix, bText.length - suffix);
  const aPos = aStart + prefix;
  const bPos = bStart + prefix;
  const pushWholeMiddle = () => out.push(new Change(aPos, aPos + middleA.length, bPos, bPos + middleB.length));

  const budget = deadline - Date.now();
  const middleLength = middleA.length + middleB.length;
  if (budget <= 0 || middleA.length === 0 || middleB.length === 0 || middleLength > CLIPBOARD_COMPARE_MAX_CHAR_DIFF_LINE_LENGTH) {
    pushWholeMiddle();
    return;
  }
  const maxEditLength = Math.min(CLIPBOARD_COMPARE_MAX_CHAR_EDIT_DISTANCE, Math.max(1, Math.floor(CLIPBOARD_COMPARE_CHAR_DIFF_WORK / Math.max(1, middleLength))));
  const parts = diffChars(middleA, middleB, { timeout: budget, maxEditLength });
  if (!parts) {
    pushWholeMiddle();
    return;
  }
  let aPosCursor = aPos;
  let bPosCursor = bPos;
  for (const change of parts) {
    const length = change.value.length;
    if (change.removed) {
      out.push(new Change(aPosCursor, aPosCursor + length, bPosCursor, bPosCursor));
      aPosCursor += length;
    } else if (change.added) {
      out.push(new Change(aPosCursor, aPosCursor, bPosCursor, bPosCursor + length));
      bPosCursor += length;
    } else {
      aPosCursor += length;
      bPosCursor += length;
    }
  }
}

/**
 * Emit the differences inside one line pair.
 *
 * `ignoreWhitespace` compares only the trimmed line bodies, so leading/trailing
 * whitespace and the presence of the line break never show up as a difference
 * — even on lines whose content did change. Exact mode compares the whole line
 * including its break.
 */
function emitLinePairChanges(a: string, b: string, aLine: DiffLine, bLine: DiffLine, ignoreWhitespace: boolean, deadline: number, out: Change[]): void {
  if (ignoreWhitespace) {
    const aSpan = trimmedBodySpan(a, aLine);
    const bSpan = trimmedBodySpan(b, bLine);
    emitMiddleDiff(aSpan.start, bSpan.start, a.slice(aSpan.start, aSpan.end), b.slice(bSpan.start, bSpan.end), deadline, out);
    return;
  }
  emitMiddleDiff(aLine.start, bLine.start, a.slice(aLine.start, aLine.next), b.slice(bLine.start, bLine.next), deadline, out);
}

/**
 * O(n) positional diff used when the line-array diff hits its edit-distance or
 * time budget. Equal leading and trailing lines are trimmed first so an
 * insertion, deletion or substitution block in the middle of a long document
 * stays aligned; the remaining middle is paired by index. The result is a
 * complete, monotonically ordered change list.
 */
function buildPositionalFallback(a: string, b: string, ignoreWhitespace: boolean, deadline: number): Change[] {
  const aLines = toPairingLines(a, ignoreWhitespace);
  const bLines = toPairingLines(b, ignoreWhitespace);
  const aKeys = aLines.map((line) => lineKey(a, line, ignoreWhitespace));
  const bKeys = bLines.map((line) => lineKey(b, line, ignoreWhitespace));
  const minLength = Math.min(aKeys.length, bKeys.length);
  let prefix = 0;
  while (prefix < minLength && aKeys[prefix] === bKeys[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLength - prefix && aKeys[aKeys.length - 1 - suffix] === bKeys[bKeys.length - 1 - suffix]) suffix += 1;

  const aStart = prefix;
  const aEnd = aLines.length - suffix;
  const bStart = prefix;
  const bEnd = bLines.length - suffix;
  const out: Change[] = [];
  const paired = Math.min(aEnd - aStart, bEnd - bStart);
  for (let offset = 0; offset < paired; offset += 1) {
    emitLinePairChanges(a, b, aLines[aStart + offset], bLines[bStart + offset], ignoreWhitespace, deadline, out);
  }
  const afterPairedA = paired > 0 ? aLines[aStart + paired - 1].next : (aLines[aStart]?.start ?? a.length);
  const afterPairedB = paired > 0 ? bLines[bStart + paired - 1].next : (bLines[bStart]?.start ?? b.length);
  if (aEnd - aStart > paired) {
    out.push(new Change(aLines[aStart + paired].start, aLines[aEnd - 1].next, afterPairedB, afterPairedB));
  } else if (bEnd - bStart > paired) {
    out.push(new Change(afterPairedA, afterPairedA, bLines[bStart + paired].start, bLines[bEnd - 1].next));
  }
  return out;
}

/**
 * Build the `diffConfig.override` for `@codemirror/merge`'s `MergeView`.
 *
 * Changes are line-aligned and narrowed to the differing characters. The list
 * is complete and monotonic — applying it to `A` reproduces `B` — because
 * `MergeView` maps later incremental edits through it; callers that use the
 * result for a live merge view must therefore keep `ignoreWhitespace` off (the
 * compare dialog always feeds MergeView the exact diff and applies the
 * whitespace-insensitive view on top for display only).
 *
 * Note that `MergeView` runs `presentableDiff` on top of this override, which
 * may widen very short or very long changes back to word boundaries; that only
 * ever makes a highlighted range larger than reported here.
 */
export function createClipboardCompareDiffOverride(options: ClipboardCompareDiffOptions = {}): (a: string, b: string) => readonly Change[] {
  const ignoreWhitespace = options.ignoreWhitespace === true;
  const timeoutMs = options.timeoutMs ?? CLIPBOARD_COMPARE_DIFF_TIMEOUT_MS;
  return (a: string, b: string): readonly Change[] => {
    if (a === b) return [];
    const deadline = Date.now() + timeoutMs;
    const aLines = toPairingLines(a, ignoreWhitespace);
    const bLines = toPairingLines(b, ignoreWhitespace);
    const diffed = diffArrays(
      aLines.map((line) => lineKey(a, line, ignoreWhitespace)),
      bLines.map((line) => lineKey(b, line, ignoreWhitespace)),
      { timeout: Math.max(0, deadline - Date.now()), maxEditLength: CLIPBOARD_COMPARE_MAX_LINE_EDIT_DISTANCE },
    );
    if (!diffed) return buildPositionalFallback(a, b, ignoreWhitespace, deadline);

    const changes: Change[] = [];
    let aIndex = 0;
    let bIndex = 0;
    // End of the last consumed line on each side; the anchor for unpaired lines.
    let aPos = 0;
    let bPos = 0;
    let index = 0;
    while (index < diffed.length) {
      const entry = diffed[index];
      if (!entry.added && !entry.removed) {
        aIndex += entry.value.length;
        bIndex += entry.value.length;
        aPos = aLines[aIndex - 1].next;
        bPos = bLines[bIndex - 1].next;
        index += 1;
        continue;
      }

      const removed: DiffLine[] = [];
      const added: DiffLine[] = [];
      while (index < diffed.length && (diffed[index].added || diffed[index].removed)) {
        const group = diffed[index];
        const target = group.removed ? removed : added;
        for (let offset = 0; offset < group.value.length; offset += 1) target.push(group.removed ? aLines[aIndex++] : bLines[bIndex++]);
        index += 1;
      }

      const paired = Math.min(removed.length, added.length);
      for (let offset = 0; offset < paired; offset += 1) emitLinePairChanges(a, b, removed[offset], added[offset], ignoreWhitespace, deadline, changes);

      // Lines left without a partner become one block change anchored right
      // after the paired lines on both sides, so both sides stay aligned.
      const afterPairedA = paired ? removed[paired - 1].next : aPos;
      const afterPairedB = paired ? added[paired - 1].next : bPos;
      if (removed.length > paired) {
        changes.push(new Change(removed[paired].start, removed[removed.length - 1].next, afterPairedB, afterPairedB));
      } else if (added.length > paired) {
        changes.push(new Change(afterPairedA, afterPairedA, added[paired].start, added[added.length - 1].next));
      }

      if (removed.length > 0) aPos = removed[removed.length - 1].next;
      if (added.length > 0) bPos = added[added.length - 1].next;
    }
    return changes;
  };
}

/**
 * Whether a reported change only inserts, removes or moves whitespace.
 *
 * `beforeText`/`afterText` are the two sides of one change fragment (not whole
 * lines): both fragments must consist purely of whitespace, so indentation,
 * trailing spaces, line breaks and spaces added or removed between words count
 * as whitespace-only, while anything touching real characters (`a` → `b`) does
 * not. The comparison dialog dims these changes so formatting noise stays
 * distinguishable from real content differences.
 */
export function isWhitespaceOnlyChangeText(beforeText: string, afterText: string): boolean {
  if (beforeText === afterText) return false;
  return beforeText.trim() === "" && afterText.trim() === "";
}

/** Switches the compare view's display diff between exact and whitespace-insensitive. */
export const clipboardCompareIgnoreWhitespaceEffect = StateEffect.define<boolean>();

/** Per-editor flag read by the compare highlight plugin to pick which diff to draw. */
export const clipboardCompareIgnoreWhitespaceField = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(clipboardCompareIgnoreWhitespaceEffect)) value = effect.value;
    }
    return value;
  },
});

export function clipboardCompareIgnoreWhitespaceOf(state: EditorState): boolean {
  return state.field(clipboardCompareIgnoreWhitespaceField, false) ?? false;
}

/**
 * Switches both panes between exact and whitespace-insensitive display.
 *
 * The merge view's diff config never changes: its chunks always describe the
 * raw text differences, so MergeView's incremental position mapping (which
 * assumes unchanged spans are identical on both sides) stays valid while the
 * user keeps editing. Ignore-whitespace mode only changes which differences are
 * drawn (see `clipboardCompareDecorations`), so the toggle dispatches an effect
 * and never touches the documents or their undo history.
 */
export function setClipboardCompareIgnoreWhitespace(merge: MergeView, ignoreWhitespace: boolean): void {
  const effect = clipboardCompareIgnoreWhitespaceEffect.of(ignoreWhitespace);
  merge.a.dispatch({ effects: effect });
  merge.b.dispatch({ effects: effect });
}
