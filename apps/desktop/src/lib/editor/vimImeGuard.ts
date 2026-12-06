import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

type ViewModule = typeof import("@codemirror/view");
type GetVimEditor = typeof import("@replit/codemirror-vim").getCM;

const imePhysicalKeys: Record<string, string> = {
  Space: " ",
  Backquote: "`~",
  Minus: "-_",
  Equal: "=+",
  BracketLeft: "[{",
  BracketRight: "]}",
  Backslash: "\\|",
  Semicolon: ";:",
  Quote: "'\"",
  Comma: ",<",
  Period: ".>",
  Slash: "/?",
};

function imeCommandKey(event: KeyboardEvent): string | undefined {
  if (event.key !== "Process" && event.key !== "Unidentified") return event.key;
  if (/^Key[A-Z]$/.test(event.code)) {
    const letter = event.code.slice(3);
    return event.shiftKey ? letter : letter.toLowerCase();
  }
  if (/^Digit\d$/.test(event.code)) {
    const digit = event.code.slice(5);
    return event.shiftKey ? ")!@#$%^&*("[Number(digit)] : digit;
  }
  const pair = imePhysicalKeys[event.code];
  return pair?.[event.shiftKey && pair.length > 1 ? 1 : 0];
}

function isImeCompositionKeydown(event: KeyboardEvent, view: EditorView): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === "Process" || event.key === "Unidentified" || view.compositionStarted || view.composing;
}

function insertModeExitEvent(event: KeyboardEvent): KeyboardEvent | null {
  if (event.metaKey || event.altKey) return null;
  if (!event.ctrlKey && (event.key === "Escape" || event.code === "Escape")) {
    return new KeyboardEvent("keydown", { key: "Escape", code: "Escape", shiftKey: event.shiftKey });
  }
  if (event.ctrlKey && (event.key === "[" || event.code === "BracketLeft")) {
    return new KeyboardEvent("keydown", { key: "[", code: "BracketLeft", ctrlKey: true, shiftKey: event.shiftKey });
  }
  return null;
}

/** Keep IME input on Vim's command path while normal/visual mode owns the editor. */
export function createVimImeGuard({ EditorView, ViewPlugin }: Pick<ViewModule, "EditorView" | "ViewPlugin">, getCM: GetVimEditor): Extension {
  return [
    ViewPlugin.fromClass(
      class {
        constructor(private view: EditorView) {
          // CodeMirror skips its DOM key handlers during composition. Capture
          // IME keys before that check, then use Vim's existing command handler
          // so mappings, pending operators, status and multiple cursors agree.
          view.contentDOM.addEventListener("keydown", this.keydown, true);
        }

        private keydown = (event: KeyboardEvent) => {
          const cm = getCM(this.view);
          const vim = cm?.state.vim;
          if (!vim || cm.state.dialog || event.defaultPrevented) return;
          if (!isImeCompositionKeydown(event, this.view)) return;
          const plugin = cm.state.vimPlugin;
          if (!plugin) return;

          if (vim.insertMode) {
            // CodeMirror also skips insert-mode Escape/Ctrl-[ when an IME drops
            // compositionend and leaves EditorView.composing stuck true.
            const exitEvent = insertModeExitEvent(event);
            if (!exitEvent || !plugin.handleKey(exitEvent, this.view)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
          }

          if (vim.expectLiteralNext || event.ctrlKey || event.metaKey || event.altKey) return;
          const key = imeCommandKey(event);
          if (!key || key === "Dead") return;
          const handled = plugin.handleKey(new KeyboardEvent("keydown", { key, code: event.code, shiftKey: event.shiftKey }), this.view);
          if (!handled && key.length !== 1) return;
          // Even an unmapped printable key must not become SQL in normal mode.
          event.preventDefault();
          event.stopImmediatePropagation();
        };

        destroy() {
          this.view.contentDOM.removeEventListener("keydown", this.keydown, true);
        }
      },
    ),
    // Put this after vim(): let its single-character/literal handling run
    // first, then swallow text that an IME commits without a usable keydown.
    // Vim edits and clipboard paste dispatch transactions directly, so this
    // does not block commands that intentionally change the document.
    EditorView.inputHandler.of((view, _from, _to, text) => {
      const cm = getCM(view);
      const vim = cm?.state.vim;
      if (!vim || vim.insertMode || cm.state.dialog) return false;
      // An IME commit has no keydown, so `r`/`f`/`t` waiting for a literal would
      // take the text as an ordinary insertion instead of replacing the character
      // under the cursor (#11240). While a composition is open the text is still a
      // preedit — `view.composing` stays true from the first preedit until
      // compositionend — so the command must wait for the character the user
      // actually picked; codemirror-vim tracks that preedit itself.
      if (vim.expectLiteralNext && !view.composing && [...text].length === 1) {
        cm.state.vimPlugin?.handleKey(new KeyboardEvent("keydown", { key: text }), view);
        return true;
      }
      return !vim.expectLiteralNext;
    }),
  ];
}
