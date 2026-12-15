import type { ChangeSpec, Extension } from "@codemirror/state";
import type { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";

// Apple Pinyin (SCIM) and WebKit contenteditable insert ASCII space, NBSP, or
// six-per-em space (U+2006) between pinyin syllables in marked preedit text.
const SYLLABLE_SPACE_RE = /[ \u00A0\u2006]+/g;
const SPACE_SEPARATED_ASCII_SYLLABLES_RE = /^[A-Za-z]+(?:[ \u00A0\u2006]+[A-Za-z]+)+$/;
const SIX_PER_EM_SPACE = "\u2006";

interface TrackedRange {
  from: number;
  to: number;
}

interface CompositionSession {
  ranges: TrackedRange[];
  lastPreedit: string;
  sawLetterKey: boolean;
  sawSyntheticSyllableSpace: boolean;
  sawSixPerEmSpace: boolean;
  sawUnmodifiedSpace: boolean;
  sawCandidateDigit: boolean;
}

interface PendingCleanup {
  ranges: TrackedRange[];
  normalizedCommitted: string;
  attemptsRemaining: number;
}

/**
 * True when `text` consists purely of two or more ASCII letter groups
 * separated by IME syllable spaces (never matching CJK, digits, or operators).
 */
export function isSpaceSeparatedAsciiPinyin(text: string): boolean {
  return SPACE_SEPARATED_ASCII_SYLLABLES_RE.test(text);
}

function normalizeSyllableSpaces(text: string): string {
  return text.replace(SYLLABLE_SPACE_RE, " ");
}

function isUnmodifiedSpaceKey(event: KeyboardEvent): boolean {
  // Ctrl+Space / Cmd+Space / Alt+Space switch input sources on macOS and must
  // not be mistaken for an intentional spacebar press inside the composition.
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  return event.code === "Space" || event.key === " " || event.key === "Spacebar" || event.keyCode === 32;
}

function isCandidateSelectionDigitKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  return /^Digit[1-9]$/.test(event.code) || /^Numpad[1-9]$/.test(event.code) || /^[1-9]$/.test(event.key);
}

function isCompositionLetterKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (/^Key[A-Z]$/.test(event.code)) return true;
  if (/^[A-Za-z]$/.test(event.key)) return true;
  // Fallback when a platform reports Process/229 without a physical key code.
  return (event.key === "Process" || event.keyCode === 229) && !event.code;
}

function mapRanges(ranges: readonly TrackedRange[], changes: ViewUpdate["changes"], expandAtBoundaries: boolean): TrackedRange[] {
  const fromAssoc = expandAtBoundaries ? -1 : 1;
  const toAssoc = expandAtBoundaries ? 1 : -1;
  return ranges.map((range) => ({
    from: changes.mapPos(range.from, fromAssoc),
    to: changes.mapPos(range.to, toAssoc),
  }));
}

/**
 * Strip IME-synthesized syllable separator spaces when a user switches from
 * Chinese Pinyin to an English input source while candidates are still open
 * (e.g. CapsLock / Ctrl+Space / Globe on macOS WKWebView).
 *
 * On macOS WebKit, switching input sources unmarks the active pinyin preedit
 * verbatim (`"se lect"` / `"ce\u2006shi"`) instead of compacting it into
 * `"select"` / `"ceshi"`. To avoid false positives, spaces are only removed
 * when all of the following hold:
 *   1. The text comes from a completed IME composition (`compositionend`).
 *   2. The committed text is pure ASCII letters separated by syllable spaces
 *      and matches the uncommitted preedit text.
 *   3. Neither unmodified Space nor a digit candidate key (`1`-`9`) was
 *      pressed during the composition.
 *   4. Keyboard letter input produced the preedit spaces (excluding voice
 *      dictation and non-keyboard insertions), or the text uses Apple's
 *      six-per-em syllable space (`U+2006`).
 */
export function createQueryEditorImeSyllableSpaceGuard(plugin: typeof ViewPlugin): Extension {
  return plugin.fromClass(
    class {
      private session: CompositionSession | null = null;
      private pendingCleanup: PendingCleanup | null = null;
      private destroyed = false;

      constructor(private view: EditorView) {
        // CodeMirror suppresses DOM key handlers while composing > 0; capture
        // keydowns directly so Space, candidate digits, and letter keys are observed.
        view.contentDOM.addEventListener("keydown", this.onKeyDown, true);
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        const isComposeUpdate = this.view.composing || update.transactions.some((tr) => tr.isUserEvent("input.type.compose"));

        if (this.session) {
          this.session.ranges = mapRanges(this.session.ranges, update.changes, isComposeUpdate);
        }

        if (this.pendingCleanup) {
          this.pendingCleanup.ranges = mapRanges(this.pendingCleanup.ranges, update.changes, isComposeUpdate);
        }
      }

      private observePreedit(session: CompositionSession, text: string) {
        session.lastPreedit = text;
        if (!text) return;
        if (text.includes(SIX_PER_EM_SPACE)) {
          session.sawSixPerEmSpace = true;
        }
        if (isSpaceSeparatedAsciiPinyin(text) && !session.sawUnmodifiedSpace) {
          session.sawSyntheticSyllableSpace = true;
        }
      }

      private onKeyDown = (event: KeyboardEvent) => {
        const session = this.session;
        if (!session) return;
        if (isUnmodifiedSpaceKey(event)) {
          session.sawUnmodifiedSpace = true;
          return;
        }
        if (isCandidateSelectionDigitKey(event)) {
          session.sawCandidateDigit = true;
          return;
        }
        if (isCompositionLetterKey(event)) {
          session.sawLetterKey = true;
        }
      };

      onCompositionStart() {
        this.pendingCleanup = null;
        this.session = {
          ranges: this.view.state.selection.ranges.map((range) => ({ from: range.from, to: range.to })),
          lastPreedit: "",
          sawLetterKey: false,
          sawSyntheticSyllableSpace: false,
          sawSixPerEmSpace: false,
          sawUnmodifiedSpace: false,
          sawCandidateDigit: false,
        };
      }

      onCompositionUpdate(event: CompositionEvent) {
        if (!this.session) this.onCompositionStart();
        if (this.session) this.observePreedit(this.session, event.data ?? "");
      }

      onCompositionEnd(event: CompositionEvent) {
        const session = this.session;
        this.session = null;
        if (!session || this.view.state.readOnly) return;

        const committedText = event.data ?? "";
        if (!committedText || !isSpaceSeparatedAsciiPinyin(committedText)) return;
        if (session.sawUnmodifiedSpace || session.sawCandidateDigit) return;

        const hasSixPerEmSpace = session.sawSixPerEmSpace || committedText.includes(SIX_PER_EM_SPACE);
        if (!session.sawSyntheticSyllableSpace && !hasSixPerEmSpace) return;
        if (!session.sawLetterKey && !hasSixPerEmSpace) return;

        const normalizedCommitted = normalizeSyllableSpaces(committedText);
        if (session.lastPreedit && normalizeSyllableSpaces(session.lastPreedit) !== normalizedCommitted) return;

        this.pendingCleanup = {
          ranges: session.ranges,
          normalizedCommitted,
          // Attempt once after CodeMirror's own compositionend flush, with one
          // microtask retry in case that flush ran after our first attempt. A DOM
          // change that lands after compositionend is flushed as plain `input.type`
          // and does not extend these ranges, so it is not picked up.
          attemptsRemaining: 2,
        };
        Promise.resolve().then(() => this.tryFlushPendingCleanup());
      }

      private tryFlushPendingCleanup() {
        const pending = this.pendingCleanup;
        if (!pending || this.destroyed) return;
        if (this.view.state.readOnly || this.view.composing || this.view.compositionStarted) {
          this.pendingCleanup = null;
          return;
        }

        const doc = this.view.state.doc;
        const changes: ChangeSpec[] = [];
        let lastTo = 0;
        for (const range of pending.ranges) {
          if (range.from < lastTo || range.from >= range.to || range.to > doc.length) continue;
          const docText = doc.sliceString(range.from, range.to);
          if (!isSpaceSeparatedAsciiPinyin(docText)) continue;
          if (normalizeSyllableSpaces(docText) !== pending.normalizedCommitted) continue;
          for (const match of docText.matchAll(SYLLABLE_SPACE_RE)) {
            const start = range.from + match.index;
            changes.push({ from: start, to: start + match[0].length });
          }
          lastTo = range.to;
        }

        if (changes.length > 0) {
          this.pendingCleanup = null;
          const changeSet = this.view.state.changes(changes);
          // Reuse `input.type.compose` so CodeMirror's history joins this
          // cleanup into the composition's single undo step.
          this.view.dispatch({
            changes: changeSet,
            selection: this.view.state.selection.map(changeSet),
            scrollIntoView: true,
            userEvent: "input.type.compose",
          });
          return;
        }

        pending.attemptsRemaining -= 1;
        if (pending.attemptsRemaining > 0) {
          Promise.resolve().then(() => this.tryFlushPendingCleanup());
        } else {
          this.pendingCleanup = null;
        }
      }

      destroy() {
        this.destroyed = true;
        this.session = null;
        this.pendingCleanup = null;
        this.view.contentDOM.removeEventListener("keydown", this.onKeyDown, true);
      }
    },
    {
      eventHandlers: {
        compositionstart() {
          this.onCompositionStart();
          return false;
        },
        compositionupdate(event) {
          this.onCompositionUpdate(event);
          return false;
        },
        compositionend(event) {
          this.onCompositionEnd(event);
          return false;
        },
      },
    },
  );
}
