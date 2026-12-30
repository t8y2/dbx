import { describe, expect, it } from "vitest";
import { buildEditorFontThemeRules } from "@/lib/editor/editorThemes";
import { DEFAULT_SQL_EDITOR_LINE_HEIGHT, SQL_EDITOR_LINE_HEIGHT_CSS_VAR } from "@/lib/editor/sqlEditorLineHeight";

describe("buildEditorFontThemeRules cursor geometry", () => {
  it("delegates .cm-cursor height and vertical alignment to CodeMirror drawSelection while preserving fractional-zoom border width", () => {
    const rules = buildEditorFontThemeRules() as Record<string, Record<string, string> | undefined>;
    const contentRule = rules[".cm-content"];
    const cursorRule = rules[".cm-cursor"];

    expect(contentRule?.lineHeight).toBe(`var(${SQL_EDITOR_LINE_HEIGHT_CSS_VAR}, ${DEFAULT_SQL_EDITOR_LINE_HEIGHT})`);
    expect(cursorRule).toBeDefined();
    expect(cursorRule?.height).toBeUndefined();
    expect(cursorRule?.marginTop).toBeUndefined();
    expect(cursorRule?.transform).toBeUndefined();
    expect(cursorRule?.borderLeftWidth).toBe("2px");
    expect(cursorRule?.marginLeft).toBe("-1px");
  });
});
