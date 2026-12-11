import { Prec, StateEffect, StateField, type ChangeSpec, type EditorState, type Extension, type Transaction } from "@codemirror/state";
import { EditorView, keymap, type Command, type KeyBinding } from "@codemirror/view";
import { eventToModifierOnlyShortcut, matchesShortcut } from "@/lib/editor/keyboardShortcuts";
import { createQueryEditorLineCommentShortcutBindings } from "@/lib/editor/queryEditorLineComment";
import { shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";
import { nacosConfigCommentTokens } from "@/lib/nacos/nacosConfigLanguage";

const COMMENT_SEQUENCE_TIMEOUT_MS = 4000;

export interface NacosConfigEditorBasicModules {
  view: Pick<typeof import("@codemirror/view"), "lineNumbers" | "highlightActiveLineGutter" | "highlightSpecialChars" | "drawSelection" | "dropCursor" | "rectangularSelection" | "crosshairCursor" | "highlightActiveLine" | "keymap">;
  state: Pick<typeof import("@codemirror/state"), "EditorState">;
  language: Pick<typeof import("@codemirror/language"), "foldGutter" | "indentOnInput" | "syntaxHighlighting" | "defaultHighlightStyle" | "bracketMatching" | "foldKeymap">;
  commands: Pick<typeof import("@codemirror/commands"), "history" | "defaultKeymap" | "historyKeymap" | "toggleComment">;
  search: Pick<typeof import("@codemirror/search"), "highlightSelectionMatches" | "searchKeymap">;
  autocomplete: Pick<typeof import("@codemirror/autocomplete"), "closeBrackets" | "autocompletion" | "closeBracketsKeymap" | "completionKeymap">;
  lint: Pick<typeof import("@codemirror/lint"), "lintKeymap">;
}

export interface NacosConfigEditorShortcutOptions {
  commentShortcut: string;
  selectLineEndsShortcut: string;
  readOnly: boolean;
  commentsSupported: boolean;
  runToggleComment: Command;
  runSelectLineEnds: Command;
  platform?: string;
}

/**
 * Mirrors CodeMirror's `basicSetup` extension list while omitting `toggleComment`
 * from `defaultKeymap` so DBX's configurable `toggleLineComment` shortcut owns
 * commenting and allows clean unbinding/reassignment of `Mod+/`.
 */
export function createNacosConfigEditorBasicExtensions(modules: NacosConfigEditorBasicModules): Extension[] {
  const { view, state, language, commands, search, autocomplete, lint } = modules;
  return [
    view.lineNumbers(),
    view.highlightActiveLineGutter(),
    view.highlightSpecialChars(),
    commands.history(),
    language.foldGutter(),
    view.drawSelection(),
    view.dropCursor(),
    state.EditorState.allowMultipleSelections.of(true),
    language.indentOnInput(),
    language.syntaxHighlighting(language.defaultHighlightStyle, { fallback: true }),
    language.bracketMatching(),
    autocomplete.closeBrackets(),
    autocomplete.autocompletion(),
    view.rectangularSelection(),
    view.crosshairCursor(),
    view.highlightActiveLine(),
    search.highlightSelectionMatches(),
    view.keymap.of([...autocomplete.closeBracketsKeymap, ...commands.defaultKeymap.filter(({ run }) => run !== commands.toggleComment), ...search.searchKeymap, ...commands.historyKeymap, ...language.foldKeymap, ...autocomplete.completionKeymap, ...lint.lintKeymap]),
    mixedBlockCommentToggleField,
  ];
}

function createNacosConfigCommentSequenceExtension(strokes: string[], runToggleComment: Command, platform?: string): Extension[] {
  let nextStroke = 0;
  let expiresAt = 0;

  // CodeMirror rejects shared prefixes at keymap construction. Let existing bindings
  // handle the first stroke before starting a sequence, then give remaining strokes priority.
  return [
    Prec.highest(
      EditorView.domEventHandlers({
        keydown(event, view) {
          if (nextStroke === 0 || event.repeat || eventToModifierOnlyShortcut(event)) return false;
          if (event.timeStamp >= expiresAt || !matchesShortcut(event, strokes[nextStroke], platform)) {
            nextStroke = 0;
            return false;
          }
          nextStroke += 1;
          if (nextStroke === strokes.length) {
            nextStroke = 0;
            return runToggleComment(view);
          }
          expiresAt = event.timeStamp + COMMENT_SEQUENCE_TIMEOUT_MS;
          return true;
        },
        blur() {
          nextStroke = 0;
        },
        compositionstart() {
          nextStroke = 0;
        },
      }),
    ),
    Prec.lowest(
      EditorView.domEventHandlers({
        keydown(event) {
          if (event.repeat || eventToModifierOnlyShortcut(event) || !matchesShortcut(event, strokes[0], platform)) return false;
          nextStroke = 1;
          expiresAt = event.timeStamp + COMMENT_SEQUENCE_TIMEOUT_MS;
          return true;
        },
      }),
    ),
  ];
}

export interface NacosConfigCommentTarget {
  state: EditorState;
  dispatch: (transaction: Transaction) => void;
}

interface BlockCommentSpan {
  from: number;
  to: number;
  closed: boolean;
}

interface SelectedLineRange {
  from: number;
  to: number;
  singleLine: boolean;
}

interface MixedBlockCommentToggleState {
  open: string;
  close: string;
  addedSpans: Array<{ from: number; to: number }>;
}

const setMixedBlockCommentToggle = StateEffect.define<MixedBlockCommentToggleState | null>();

const mixedBlockCommentToggleField = StateField.define<MixedBlockCommentToggleState | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setMixedBlockCommentToggle)) {
        return effect.value;
      }
    }
    if (tr.docChanged || (tr.selection && !tr.selection.eq(tr.startState.selection))) {
      return null;
    }
    return value;
  },
});

function findBlockCommentSpans(doc: string, open: string, close: string): BlockCommentSpan[] {
  const spans: BlockCommentSpan[] = [];
  let offset = 0;
  while (offset < doc.length) {
    const openIndex = doc.indexOf(open, offset);
    if (openIndex < 0) break;
    const cdataIndex = doc.indexOf("<![CDATA[", offset);
    if (cdataIndex >= 0 && cdataIndex < openIndex) {
      const cdataEnd = doc.indexOf("]]>", cdataIndex + 9);
      if (cdataEnd < 0) break;
      offset = cdataEnd + 3;
      continue;
    }
    const closeIndex = doc.indexOf(close, openIndex + open.length);
    if (closeIndex < 0) {
      spans.push({ from: openIndex, to: doc.length, closed: false });
      break;
    }
    const to = closeIndex + close.length;
    spans.push({ from: openIndex, to, closed: true });
    offset = to;
  }
  return spans;
}

function collectSelectedLineRanges(state: EditorState): SelectedLineRange[] {
  const ranges: SelectedLineRange[] = [];
  for (const selection of state.selection.ranges) {
    const fromLine = state.doc.lineAt(selection.from);
    let toLine = selection.to <= fromLine.to ? fromLine : state.doc.lineAt(selection.to);
    if (toLine.from > fromLine.from && toLine.from === selection.to) {
      toLine = selection.to === fromLine.to + 1 ? fromLine : state.doc.lineAt(selection.to - 1);
    }
    const last = ranges[ranges.length - 1];
    if (last && last.to >= fromLine.from) {
      last.to = Math.max(last.to, toLine.to);
      last.singleLine = false;
    } else {
      ranges.push({
        from: fromLine.from,
        to: toLine.to,
        singleLine: fromLine.number === toLine.number,
      });
    }
  }
  return ranges;
}

function trimSegmentBounds(doc: string, from: number, to: number): { from: number; to: number } | null {
  let start = from;
  let end = to;
  while (start < end && /\s/.test(doc[start])) start += 1;
  while (end > start && /\s/.test(doc[end - 1])) end -= 1;
  return start < end ? { from: start, to: end } : null;
}

function toggleBlockCommentWithoutNesting(target: NacosConfigCommentTarget, block: { open: string; close: string }): boolean {
  const { state } = target;
  if (state.readOnly) return false;

  const doc = state.doc.toString();
  const spans = findBlockCommentSpans(doc, block.open, block.close);
  const lineRanges = collectSelectedLineRanges(state);
  const uncommentedSegments: Array<{ from: number; to: number }> = [];
  const overlappingClosedSpans = new Map<number, BlockCommentSpan>();
  let hasExistingOverlap = false;

  for (const range of lineRanges) {
    const overlapping = spans.filter((span) => (range.from === range.to ? span.from <= range.from && range.from <= span.to : span.to > range.from && span.from < range.to));
    if (overlapping.length > 0) hasExistingOverlap = true;
    for (const span of overlapping) {
      if (span.closed) overlappingClosedSpans.set(span.from, span);
    }

    let cursor = range.from;
    let foundNonWhitespace = false;
    for (const span of overlapping) {
      if (span.from > cursor) {
        const trimmed = trimSegmentBounds(doc, cursor, Math.min(span.from, range.to));
        if (trimmed) {
          uncommentedSegments.push(trimmed);
          foundNonWhitespace = true;
        }
      }
      cursor = Math.max(cursor, span.to);
    }
    if (cursor < range.to) {
      const trimmed = trimSegmentBounds(doc, cursor, range.to);
      if (trimmed) {
        uncommentedSegments.push(trimmed);
        foundNonWhitespace = true;
      }
    }
    if (!foundNonWhitespace && overlapping.length === 0 && range.singleLine) {
      uncommentedSegments.push({ from: range.to, to: range.to });
    }
  }

  if (uncommentedSegments.length > 0) {
    const openPrefix = `${block.open} `;
    const closeSuffix = ` ${block.close}`;
    const changes: ChangeSpec[] = [];
    const addedSpans: Array<{ from: number; to: number }> = [];
    let delta = 0;
    for (const { from, to } of uncommentedSegments) {
      changes.push({ from, insert: openPrefix }, { from: to, insert: closeSuffix });
      const spanFrom = from + delta;
      delta += openPrefix.length + closeSuffix.length;
      addedSpans.push({ from: spanFrom, to: to + delta });
    }
    const effects = hasExistingOverlap ? setMixedBlockCommentToggle.of({ open: block.open, close: block.close, addedSpans }) : setMixedBlockCommentToggle.of(null);
    target.dispatch(state.update({ changes, effects }));
    return true;
  }

  if (overlappingClosedSpans.size > 0) {
    const mixedToggle = state.field(mixedBlockCommentToggleField, false);
    const orderedSpans = [...overlappingClosedSpans.values()].sort((a, b) => a.from - b.from);
    const spansToUncomment = mixedToggle && mixedToggle.open === block.open && mixedToggle.close === block.close ? orderedSpans.filter((span) => mixedToggle.addedSpans.some((added) => added.from === span.from && added.to === span.to)) : orderedSpans;
    if (spansToUncomment.length === 0) return false;
    const changes: ChangeSpec[] = [];
    for (const span of spansToUncomment) {
      const openEnd = span.from + block.open.length;
      const closeStart = span.to - block.close.length;
      const openRemovedTo = doc[openEnd] === " " && openEnd + 1 <= closeStart ? openEnd + 1 : openEnd;
      const closeRemovedFrom = doc[closeStart - 1] === " " && closeStart - 1 >= openRemovedTo ? closeStart - 1 : closeStart;
      changes.push({ from: span.from, to: openRemovedTo }, { from: closeRemovedFrom, to: span.to });
    }
    target.dispatch(state.update({ changes, effects: setMixedBlockCommentToggle.of(null) }));
    return true;
  }

  return false;
}

/**
 * Toggles comments for Nacos configs. Line-comment formats delegate to CodeMirror's
 * `toggleComment`; XML/HTML block-comment formats skip existing `<!-- ... -->` spans
 * so toggling selections that mix comments and active tags never produces nested comments.
 */
export function toggleNacosConfigComment(target: NacosConfigCommentTarget, format?: string, fallbackToggleComment?: ((target: NacosConfigCommentTarget) => boolean) | null): boolean {
  if (target.state.readOnly) return false;
  const tokens = nacosConfigCommentTokens(format);
  if (!tokens) return false;
  if (tokens.line) return fallbackToggleComment?.(target) ?? false;
  if (tokens.block) return toggleBlockCommentWithoutNesting(target, tokens.block);
  return false;
}

export function createNacosConfigEditorShortcutExtensions(options: NacosConfigEditorShortcutOptions): Extension[] {
  const commentShortcut = options.readOnly || !options.commentsSupported ? "" : options.commentShortcut.trim();
  const strokes = commentShortcut ? commentShortcut.split(/\s+/) : [];
  const commentBindings = strokes.length === 1 ? createQueryEditorLineCommentShortcutBindings(commentShortcut, options.runToggleComment, options.platform) : [];
  const selectLineEndsKey = shortcutToCodeMirrorKey(options.selectLineEndsShortcut);
  const keyBindings: KeyBinding[] = [...commentBindings];
  if (selectLineEndsKey) {
    keyBindings.push({ key: selectLineEndsKey, preventDefault: true, run: options.runSelectLineEnds });
  }
  return [...(keyBindings.length > 0 ? [Prec.highest(keymap.of(keyBindings))] : []), ...(strokes.length > 1 ? createNacosConfigCommentSequenceExtension(strokes, options.runToggleComment, options.platform) : [])];
}
