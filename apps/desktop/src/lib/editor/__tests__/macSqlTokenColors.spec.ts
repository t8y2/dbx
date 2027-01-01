// @vitest-environment happy-dom
import { sql } from "@codemirror/lang-sql";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEditorTheme, loadSqlEditorTheme } from "../editorThemes";
import { withMacSqlTokenColors } from "../macSqlTokenColors";

// happy-dom doesn't evaluate WebKit paints or forced-colors. Match the actual
// generated screen rules against a mounted editor's token instead.
function tokenStyles(theme: Extension) {
  const view = new EditorView({ parent: document.body, doc: "SELECT id FROM items", extensions: [sql(), theme] });
  try {
    const keyword = view.contentDOM.querySelector(".cm-line span")!;
    expect(keyword.textContent).toBe("SELECT");
    const styles: CSSStyleRule[] = [];
    const sheet = new CSSStyleSheet();
    for (const module of view.state.facet(EditorView.styleModule)) {
      sheet.replaceSync(module.getRules());
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSMediaRule) {
          for (const nested of rule.cssRules) if (nested instanceof CSSStyleRule) styles.push(nested);
        } else if (rule instanceof CSSStyleRule) styles.push(rule);
      }
    }
    const fill = () => styles.find((rule) => rule.style.getPropertyValue("-webkit-text-fill-color") && keyword.matches(rule.selectorText))?.style;
    const token = fill();
    const original = styles.find((rule) => rule.style.color && keyword.matches(rule.selectorText) && rule.style.color !== "inherit")?.style.color;
    keyword.classList.add("cm-sql-error");
    const diagnostic = fill();
    keyword.classList.remove("cm-sql-error");
    keyword.innerHTML = "<span class='cm-sql-table-name'>SELECT</span>";
    return { original, token, diagnostic, nested: fill() };
  } finally {
    view.destroy();
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("macOS SQL syntax colors", () => {
  it.each(["one-dark", "vscode-light", "idea-dark", "custom"] as const)("preserves %s keyword paint without overriding semantic marks", async (name) => {
    const theme = await loadEditorTheme(name);
    const adjusted = withMacSqlTokenColors(EditorView, theme);
    const { original, token, diagnostic, nested } = tokenStyles(adjusted);
    expect(original).toBeTruthy();
    expect(token?.getPropertyValue("-webkit-text-fill-color")).toBe(original);
    expect(token?.color).toBe("inherit");
    expect(diagnostic).toBeUndefined();
    expect(nested).toBeUndefined();
    expect(withMacSqlTokenColors(EditorView, theme)).toBe(adjusted);
    expect(tokenStyles(theme).token).toBeUndefined();
  });

  it("only changes the macOS desktop SQL theme", async () => {
    vi.stubGlobal("navigator", { userAgent: "Macintosh" });
    expect(tokenStyles(await loadSqlEditorTheme("one-dark")).token).toBeUndefined();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.stubGlobal("navigator", { userAgent: "Windows" });
    expect(tokenStyles(await loadSqlEditorTheme("one-dark")).token).toBeUndefined();
    vi.stubGlobal("navigator", { userAgent: "Macintosh" });
    expect(tokenStyles(await loadSqlEditorTheme("one-dark")).token).toBeDefined();
  });

  it("leaves a theme untouched without constructable stylesheets", async () => {
    const theme = await loadEditorTheme("nord");
    vi.stubGlobal("CSSStyleSheet", undefined);
    expect(withMacSqlTokenColors(EditorView, theme)).toBe(theme);
  });
});
