import { highlightingFor } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

const cache = new WeakMap<Extension, Extension>();

// Even with a collapsed caret, an IME can request attributed text around the
// insertion point. WKWebView reconstructs fonts for each differently colored
// run. Paint the token with text-fill while keeping the line's native color.
// Resolve the active highlighter once per theme, never on input or DOM changes.
export function withMacSqlTokenColors(view: typeof EditorView, theme: Extension): Extension {
  const cached = cache.get(theme);
  if (cached) return cached;
  if (typeof CSSStyleSheet === "undefined" || !CSSStyleSheet.prototype.replaceSync || typeof CSS === "undefined" || !CSS.supports?.("-webkit-text-fill-color", "currentColor")) return theme;

  const state = EditorState.create({ extensions: theme });
  const classes = highlightingFor(state, [
    tags.keyword,
    tags.typeName,
    tags.standard(tags.name),
    tags.number,
    tags.string,
    tags.bool,
    tags.null,
    tags.name,
    tags.special(tags.string),
    tags.special(tags.name),
    tags.lineComment,
    tags.blockComment,
    tags.operator,
    tags.punctuation,
    tags.paren,
    tags.brace,
    tags.bracket,
  ]);
  if (!classes) return theme;

  const selectors = new Set(classes.split(" ").map((name) => `.${name}`));
  const sheet = new CSSStyleSheet();
  const rules: Parameters<typeof EditorView.theme>[0] = {};
  for (const module of state.facet(view.styleModule)) {
    sheet.replaceSync(module.getRules());
    for (const rule of sheet.cssRules) {
      if (!(rule instanceof CSSStyleRule) || !selectors.has(rule.selectorText) || !rule.style.color) continue;
      // Only plain, single-class syntax spans. Nested marks, diagnostics,
      // semantic colors and widgets must keep their own color cascade.
      const name = rule.selectorText.slice(1);
      rules[`.cm-line > span[class="${name}"]:not(:has(> *))`] = { color: "inherit", "-webkit-text-fill-color": rule.style.color };
    }
  }
  const result = Object.keys(rules).length ? [view.theme({ "@media screen and (forced-colors: none)": rules }), theme] : theme;
  cache.set(theme, result);
  return result;
}
