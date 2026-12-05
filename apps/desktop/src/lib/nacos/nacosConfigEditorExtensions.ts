import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, type Command, type KeyBinding } from "@codemirror/view";
import { eventToModifierOnlyShortcut, matchesShortcut } from "@/lib/editor/keyboardShortcuts";
import { createQueryEditorLineCommentShortcutBindings } from "@/lib/editor/queryEditorLineComment";
import { shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";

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
