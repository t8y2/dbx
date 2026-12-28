import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";

type ViewModule = typeof import("@codemirror/view");
type StateModule = typeof import("@codemirror/state");

interface EditorViewObserverInternals {
  observer?: {
    flush?: () => boolean;
  };
}

const MULTILINE_IME_BREAK_RE = /\r\n?|\n|\u2028|\u2029/;
const MULTILINE_IME_BREAK_GLOBAL_RE = /\r\n?|\n|\u2028|\u2029/g;
const NON_LF_LINE_BREAK_RE = /\r|\u2028|\u2029/;
const SESSION_CONTEXT_SAMPLE_CHARS = 32;

const MULTILINE_BEFORE_INPUT_TYPES = new Set(["insertText", "insertReplacementText", "insertFromComposition", "insertCompositionText"]);

/** Whether a string contains any newline or Unicode line/paragraph separator. */
export function hasMultilineImeLineBreak(text: string | null | undefined): boolean {
  return typeof text === "string" && text.length > 0 && MULTILINE_IME_BREAK_RE.test(text);
}

/** Whether text contains CRLF, standalone CR, or Unicode line/paragraph separators that need LF normalization. */
export function needsMultilineImeLineBreakNormalization(text: string): boolean {
  return NON_LF_LINE_BREAK_RE.test(text);
}

/** Normalize CRLF, standalone CR, and Unicode line/paragraph separators into `\n`. */
export function normalizeMultilineImeText(text: string): string {
  return text.replace(MULTILINE_IME_BREAK_GLOBAL_RE, "\n");
}

/**
 * Extract and normalize multi-line text from a `beforeinput` event payload.
 * Returns `null` for non-text input types or single-line payloads so normal typing
 * and paste/drop paths remain untouched.
 */
export function extractMultilineBeforeInputText(inputType: string, data: string | null | undefined, plainTransferText?: string | null): string | null {
  if (!MULTILINE_BEFORE_INPUT_TYPES.has(inputType)) return null;
  const raw = data ?? (inputType === "insertReplacementText" ? (plainTransferText ?? null) : null);
  if (!raw || !hasMultilineImeLineBreak(raw)) return null;
  return normalizeMultilineImeText(raw);
}

/**
 * Whether a multi-line `beforeinput` event can be safely prevented and applied
 * directly as a CodeMirror transaction without breaking an active OS preedit.
 */
export function canInterceptMultilineBeforeInput(inputType: string, cancelable: boolean, isComposing: boolean): boolean {
  if (!cancelable) return false;
  if (inputType === "insertText" || inputType === "insertReplacementText" || inputType === "insertFromComposition") return true;
  if (inputType === "insertCompositionText") return !isComposing;
  return false;
}

/**
 * Convert LF-normalized multi-line text into a CodeMirror `Text` instance while
 * respecting any custom `EditorState.lineSeparator` facet configured on `state`.
 */
export function toMultilineImeEditorText(state: EditorState, normalizedText: string): Text {
  const lineBreak = state.lineBreak;
  const encoded = lineBreak === "\n" ? normalizedText : normalizedText.replace(/\n/g, lineBreak);
  return state.toText(encoded);
}

/**
 * Compare the text that actually landed in the editor for an IME composition
 * commit against the expected normalized multi-line commit string.
 * Returns the replacement text when reconciliation is needed, or `null` when
 * the document already matches cleanly.
 */
export function resolveMultilineCompositionRepair(currentCommittedText: string, expectedNormalizedText: string): string | null {
  if (!hasMultilineImeLineBreak(expectedNormalizedText)) return null;
  if (currentCommittedText === expectedNormalizedText) return null;
  return expectedNormalizedText;
}

function resolveBeforeInputTargetRange(view: EditorView, event: InputEvent): { from: number; to: number } | null {
  if (typeof event.getTargetRanges !== "function") return null;
  const ranges = event.getTargetRanges();
  if (!ranges || ranges.length === 0) return null;
  const target = ranges[0];
  if (!target) return null;
  if (!view.contentDOM.contains(target.startContainer) || !view.contentDOM.contains(target.endContainer)) return null;
  try {
    const start = view.posAtDOM(target.startContainer, target.startOffset);
    const end = view.posAtDOM(target.endContainer, target.endOffset);
    const maxPos = view.state.doc.length;
    return {
      from: Math.max(0, Math.min(start, end, maxPos)),
      to: Math.max(0, Math.min(Math.max(start, end), maxPos)),
    };
  } catch {
    return null;
  }
}

interface SessionContextBounds {
  prefixLen: number;
  suffixLen: number;
  prefixSample: string;
  suffixSample: string;
}

function createSessionBounds(doc: Text, from: number, to: number): SessionContextBounds {
  const safeFrom = Math.max(0, Math.min(from, doc.length));
  const safeTo = Math.max(safeFrom, Math.min(to, doc.length));
  return {
    prefixLen: safeFrom,
    suffixLen: doc.length - safeTo,
    prefixSample: doc.sliceString(Math.max(0, safeFrom - SESSION_CONTEXT_SAMPLE_CHARS), safeFrom, "\n"),
    suffixSample: doc.sliceString(safeTo, Math.min(doc.length, safeTo + SESSION_CONTEXT_SAMPLE_CHARS), "\n"),
  };
}

function resolveSessionBounds(doc: Text, bounds: SessionContextBounds): { from: number; to: number } | null {
  const from = bounds.prefixLen;
  const to = doc.length - bounds.suffixLen;
  if (from < 0 || to < from || to > doc.length) return null;
  const currentPrefix = doc.sliceString(Math.max(0, from - bounds.prefixSample.length), from, "\n");
  if (currentPrefix !== bounds.prefixSample) return null;
  const currentSuffix = doc.sliceString(to, Math.min(doc.length, to + bounds.suffixSample.length), "\n");
  if (currentSuffix !== bounds.suffixSample) return null;
  return { from, to };
}

interface MultilineImeSession extends SessionContextBounds {
  active: boolean;
  expectedText: string | null;
  handledByBeforeInput: boolean;
  invalidated: boolean;
  reconcileQueued: boolean;
  standalone: boolean;
  inferStartFromFirstLine: boolean;
}

export interface QueryEditorMultilineImeModules {
  EditorView: ViewModule["EditorView"];
  ViewPlugin: ViewModule["ViewPlugin"];
  Prec?: StateModule["Prec"];
  Transaction?: StateModule["Transaction"];
}

/**
 * Preserve all lines of multi-line IME custom phrases (e.g. Sogou IME
 * `多行自定义短语` with `\r\n`, `\n`, `\r`, or Unicode line separators) across
 * Windows WebView2/Chromium and macOS WKWebView:
 *
 * 1. Cancelable multi-line `beforeinput` (`insertText`, `insertReplacementText`,
 *    `insertFromComposition`, non-composing `insertCompositionText`) is
 *    normalized and dispatched directly through CodeMirror's `inputHandler`
 *    facet, avoiding WebKit CRLF line doubling, dropped leading newlines,
 *    unsplit U+2028/U+2029 separators, and single-line DOM truncation.
 * 2. Non-cancelable multi-line IME commits (Chromium/WebView2
 *    `insertCompositionText` + `compositionend`) track the composition span
 *    via O(1) prefix/suffix anchors and reconcile after CodeMirror's
 *    `DOMObserver` flush whenever the browser truncates to the first line,
 *    duplicates lines during single-session TSF commits, or mangles line
 *    breaks — merging cleanly into one undo step via `input.type.compose` and
 *    respecting `EditorView.inputHandler` guards such as Vim normal mode.
 * 3. Direct `EditorView.inputHandler` calls carrying raw `\r`, `\r\n`,
 *    `\u2028`, or `\u2029` outside active composition are normalized into
 *    document lines without overflowing caret offsets (registered at low
 *    precedence so Vim normal-mode and quote-skipping guards run first).
 */
export function createQueryEditorMultilineImeExtension({ EditorView, ViewPlugin, Prec, Transaction }: QueryEditorMultilineImeModules): Extension {
  const fallbackInputHandler = EditorView.inputHandler.of((view, from, to, text) => {
    if (view.state.readOnly || view.composing || view.compositionStarted) return false;
    if (!needsMultilineImeLineBreakNormalization(text)) return false;
    const normalized = normalizeMultilineImeText(text);
    const insertDoc = toMultilineImeEditorText(view.state, normalized);
    view.dispatch(
      view.state.update({
        changes: { from, to, insert: insertDoc },
        selection: { anchor: from + insertDoc.length },
        scrollIntoView: true,
        userEvent: "input.type",
      }),
    );
    return true;
  });

  return [
    ViewPlugin.fromClass(
      class {
        private session: MultilineImeSession | null = null;
        private applyingRepair = false;
        private destroyed = false;

        constructor(private view: EditorView) {
          const content = view.contentDOM;
          content.addEventListener("compositionstart", this.onCompositionStart, true);
          content.addEventListener("compositionupdate", this.onCompositionUpdate, true);
          content.addEventListener("compositionend", this.onCompositionEnd, true);
          content.addEventListener("beforeinput", this.onBeforeInput, true);
          content.addEventListener("blur", this.onBlur);
        }

        update(update: ViewUpdate) {
          const session = this.session;
          if (!session || !update.docChanged || session.invalidated || this.applyingRepair) return;

          for (const tr of update.transactions) {
            if (!tr.docChanged) continue;
            if (!tr.isUserEvent("input.type") || (Transaction && tr.annotation(Transaction.addToHistory) === false)) {
              session.invalidated = true;
              return;
            }
          }

          if (!session.inferStartFromFirstLine && !resolveSessionBounds(update.state.doc, session)) {
            session.invalidated = true;
          }
        }

        private onCompositionStart = () => {
          if (this.view.state.readOnly || this.view.state.selection.ranges.length !== 1) {
            this.session = null;
            return;
          }
          const main = this.view.state.selection.main;
          this.session = {
            ...createSessionBounds(this.view.state.doc, main.from, main.to),
            active: true,
            expectedText: null,
            handledByBeforeInput: false,
            invalidated: false,
            reconcileQueued: false,
            standalone: false,
            inferStartFromFirstLine: false,
          };
        };

        private onCompositionUpdate = (event: CompositionEvent) => {
          if (!this.session?.active) return;
          if (typeof event.data === "string" && hasMultilineImeLineBreak(event.data)) {
            this.session.expectedText = normalizeMultilineImeText(event.data);
          } else if (typeof event.data === "string") {
            this.session.expectedText = null;
          }
        };

        private onBeforeInput = (event: InputEvent) => {
          if (event.defaultPrevented || this.view.state.readOnly) return;

          const plainTransfer = event.inputType === "insertReplacementText" ? (event.dataTransfer?.getData("text/plain") ?? null) : null;
          const normalized = extractMultilineBeforeInputText(event.inputType, event.data, plainTransfer);

          if (normalized === null) {
            if (this.session?.active && event.inputType === "insertCompositionText" && typeof event.data === "string") {
              this.session.expectedText = null;
            }
            return;
          }

          if (canInterceptMultilineBeforeInput(event.inputType, event.cancelable, event.isComposing)) {
            event.preventDefault();
            this.applyBeforeInputReplacement(event, normalized);
            return;
          }

          if (this.session?.active) {
            this.session.expectedText = normalized;
            return;
          }

          // Non-cancelable multi-line beforeinput outside an active composition
          // (e.g. IME direct commit on WebView2): track the range and reconcile
          // once the browser's DOM mutations flush.
          if (!this.session && !event.isComposing && !this.view.composing && !this.view.compositionStarted && this.view.state.selection.ranges.length === 1) {
            const targetRange = resolveBeforeInputTargetRange(this.view, event);
            const main = this.view.state.selection.main;
            const from = targetRange ? targetRange.from : main.from;
            const to = targetRange ? targetRange.to : main.to;
            const session: MultilineImeSession = {
              ...createSessionBounds(this.view.state.doc, from, to),
              active: false,
              expectedText: normalized,
              handledByBeforeInput: false,
              invalidated: false,
              reconcileQueued: false,
              standalone: true,
              inferStartFromFirstLine: false,
            };
            this.session = session;
            this.scheduleReconcile(session);
          }
        };

        private onCompositionEnd = (event: CompositionEvent) => {
          if (this.view.state.readOnly) {
            this.session = null;
            return;
          }

          const eventData = event.data;
          if (!this.session) {
            if (typeof eventData !== "string" || !hasMultilineImeLineBreak(eventData) || this.view.state.selection.ranges.length !== 1) return;
            const main = this.view.state.selection.main;
            const session: MultilineImeSession = {
              ...createSessionBounds(this.view.state.doc, main.from, main.to),
              active: false,
              expectedText: normalizeMultilineImeText(eventData),
              handledByBeforeInput: false,
              invalidated: false,
              reconcileQueued: false,
              standalone: false,
              inferStartFromFirstLine: true,
            };
            this.session = session;
            this.scheduleReconcile(session);
            return;
          }

          const session = this.session;
          session.active = false;

          if (typeof eventData === "string" && hasMultilineImeLineBreak(eventData)) {
            session.expectedText = normalizeMultilineImeText(eventData);
          } else if (typeof eventData === "string" && eventData.length > 0) {
            // Committed a single-line string: clear immediately with zero microtask overhead.
            this.session = null;
            return;
          }

          if (session.handledByBeforeInput || session.invalidated) {
            this.session = null;
            return;
          }

          if (session.expectedText) {
            this.scheduleReconcile(session);
            return;
          }

          // Keep an empty-data compositionend session alive through the current
          // synchronous turn so WebKit's immediate post-compositionend
          // `beforeinput("insertText")` can still replace the preedit range and
          // join undo history, then clear it in a microtask.
          queueMicrotask(() => {
            if (this.session === session && !session.reconcileQueued) this.session = null;
          });
        };

        private onBlur = () => {
          if (this.session?.active) this.session = null;
        };

        private applyBeforeInputReplacement(event: InputEvent, normalized: string) {
          const view = this.view;
          const main = view.state.selection.main;
          const targetRange = resolveBeforeInputTargetRange(view, event);
          const session = this.session;
          const sessionBounds = session && !session.invalidated ? resolveSessionBounds(view.state.doc, session) : null;
          const fromComposition = !!session && !session.invalidated;

          let replaceFrom = main.from;
          let replaceTo = main.to;
          let useReplaceSelection = false;

          if (targetRange) {
            replaceFrom = targetRange.from;
            replaceTo = targetRange.to;
            useReplaceSelection = view.state.selection.ranges.length > 1 && targetRange.from === main.from && targetRange.to === main.to;
          } else if (sessionBounds && sessionBounds.from < sessionBounds.to && main.empty && main.head === sessionBounds.to) {
            replaceFrom = sessionBounds.from;
            replaceTo = sessionBounds.to;
          } else {
            useReplaceSelection = true;
          }

          if (session) {
            session.handledByBeforeInput = true;
            session.expectedText = normalized;
          }

          const insertDoc = toMultilineImeEditorText(view.state, normalized);
          const userEvent = event.inputType === "insertFromComposition" || fromComposition ? "input.type.compose" : "input.type";
          const defaultInsert = () =>
            useReplaceSelection
              ? view.state.update(view.state.replaceSelection(insertDoc), { scrollIntoView: true, userEvent })
              : view.state.update({
                  changes: { from: replaceFrom, to: replaceTo, insert: insertDoc },
                  selection: { anchor: replaceFrom + insertDoc.length },
                  scrollIntoView: true,
                  userEvent,
                });

          this.applyingRepair = true;
          try {
            if (!view.state.facet(EditorView.inputHandler).some((handler) => handler(view, replaceFrom, replaceTo, normalized, defaultInsert))) {
              view.dispatch(defaultInsert());
            }
          } finally {
            this.applyingRepair = false;
            if (session && !session.active) this.session = null;
          }
        }

        private scheduleReconcile(session: MultilineImeSession) {
          if (session.reconcileQueued) return;
          session.reconcileQueued = true;
          // Run after CodeMirror's own `Promise.resolve().then(() => observer.flush())`
          // on compositionend, and before QueryEditor's `setTimeout(flushImeComposition, 0)`.
          queueMicrotask(() => {
            queueMicrotask(() => {
              this.reconcileSession(session);
            });
          });
        }

        private reconcileSession(session: MultilineImeSession) {
          if (this.destroyed || this.session !== session) return;
          if (session.active || session.handledByBeforeInput || session.invalidated || !session.expectedText || this.view.state.readOnly) {
            this.session = null;
            return;
          }

          (this.view as unknown as EditorViewObserverInternals).observer?.flush?.();

          if (this.destroyed || this.session !== session || session.invalidated || session.handledByBeforeInput) {
            if (this.session === session) this.session = null;
            return;
          }

          this.session = null;

          const state = this.view.state;
          const doc = state.doc;
          const expectedText = session.expectedText;

          let from: number;
          let to: number;
          if (session.inferStartFromFirstLine) {
            const head = state.selection.main.head;
            if (head >= expectedText.length && doc.sliceString(head - expectedText.length, head, "\n") === expectedText) {
              return;
            }
            const firstBreak = expectedText.indexOf("\n");
            const firstLine = firstBreak >= 0 ? expectedText.slice(0, firstBreak) : expectedText;
            const fallbackBounds = resolveSessionBounds(doc, session);
            if (firstLine.length > 0 && head >= firstLine.length && doc.sliceString(head - firstLine.length, head, "\n") === firstLine) {
              from = head - firstLine.length;
              to = head;
            } else if (fallbackBounds && fallbackBounds.from < fallbackBounds.to) {
              from = fallbackBounds.from;
              to = fallbackBounds.to;
            } else {
              from = head;
              to = head;
            }
          } else {
            const bounds = resolveSessionBounds(doc, session);
            if (!bounds) return;
            from = bounds.from;
            to = bounds.to;
          }

          const currentCommitted = doc.sliceString(from, to, "\n");
          const repairText = resolveMultilineCompositionRepair(currentCommitted, expectedText);
          if (repairText === null) return;

          const insertDoc = toMultilineImeEditorText(state, repairText);
          const userEvent = session.standalone ? "input.type" : "input.type.compose";
          const defaultInsert = () =>
            state.update({
              changes: { from, to, insert: insertDoc },
              selection: { anchor: from + insertDoc.length },
              scrollIntoView: true,
              userEvent,
            });

          this.applyingRepair = true;
          try {
            if (!state.facet(EditorView.inputHandler).some((handler) => handler(this.view, from, to, repairText, defaultInsert))) {
              this.view.dispatch(defaultInsert());
            }
          } finally {
            this.applyingRepair = false;
          }
        }

        destroy() {
          this.destroyed = true;
          this.session = null;
          const content = this.view.contentDOM;
          content.removeEventListener("compositionstart", this.onCompositionStart, true);
          content.removeEventListener("compositionupdate", this.onCompositionUpdate, true);
          content.removeEventListener("compositionend", this.onCompositionEnd, true);
          content.removeEventListener("beforeinput", this.onBeforeInput, true);
          content.removeEventListener("blur", this.onBlur);
        }
      },
    ),
    Prec ? Prec.low(fallbackInputHandler) : fallbackInputHandler,
  ];
}
