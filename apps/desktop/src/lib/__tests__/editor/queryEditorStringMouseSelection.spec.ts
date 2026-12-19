import { EditorSelection, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { createQueryEditorStringMouseSelection } from "@/lib/editor/queryEditorStringMouseSelection";
import * as semanticSelectionRanges from "@/lib/editor/sqlSemanticSelectionRanges";
import { sqlStringContentRangeAt, trimSqlStringWildcardBoundaries, type SqlSemanticSelectionOptions } from "@/lib/editor/sqlSemanticSelectionRanges";

function eventAt(position: number, assoc: -1 | 1 = 1, overrides: Partial<MouseEvent> = {}): MouseEvent {
  return {
    altKey: false,
    button: 0,
    clientX: position,
    clientY: assoc,
    detail: 2,
    ...overrides,
  } as MouseEvent;
}

function fakeView(initialState: EditorState): { view: EditorView; setState: (state: EditorState) => void } {
  let state = initialState;
  return {
    view: {
      get state() {
        return state;
      },
      posAndSideAtCoords(coords: { x: number; y: number }) {
        return { pos: coords.x, assoc: coords.y < 0 ? -1 : 1 };
      },
    } as EditorView,
    setState(nextState) {
      state = nextState;
    },
  };
}

function contentAt(doc: string, position: number, assoc: -1 | 1 = 1, options: SqlSemanticSelectionOptions = {}): string | null {
  const range = sqlStringContentRangeAt(doc, position, assoc, options);
  return range ? doc.slice(range.from, range.to) : null;
}

describe("query editor SQL string mouse selection", () => {
  it("finds the complete reported literal from its first, middle, and last segment", () => {
    const content = "2026-ads-1TH0G6A0gnI6EFujlZ3pMQ18";
    const doc = `select '${content}'`;
    const from = doc.indexOf(content);

    expect(contentAt(doc, from, 1)).toBe(content);
    expect(contentAt(doc, from + content.indexOf("ads") + 1)).toBe(content);
    expect(contentAt(doc, from + content.length, -1)).toBe(content);
  });

  it("supports punctuation, whitespace, CJK, emoji, escaped quotes, and PostgreSQL dollar quotes", () => {
    const cases: Array<{ doc: string; needle: string; expected: string; options?: SqlSemanticSelectionOptions }> = [
      { doc: "select 'a.b / c'", needle: "/", expected: "a.b / c" },
      { doc: "select '中文🙂内容'", needle: "🙂", expected: "中文🙂内容" },
      { doc: "select 'O''Reilly'", needle: "Reilly", expected: "O''Reilly" },
      { doc: "select $tag$a-b 中文$tag$", needle: "中文", expected: "a-b 中文", options: { dialect: "postgres" } },
    ];

    for (const value of cases) expect(contentAt(value.doc, value.doc.indexOf(value.needle), 1, value.options)).toBe(value.expected);
  });

  it("falls back for delimiters, empty or incomplete strings, and non-string SQL tokens", () => {
    const doc = "select 'value', \"identifier\", 123 /* 'comment' */ + 1";
    const opening = doc.indexOf("'value'");
    const closing = opening + "'value'".length - 1;

    expect(contentAt(doc, opening)).toBeNull();
    expect(contentAt(doc, closing)).toBeNull();
    expect(contentAt("select ''", "select '".length)).toBeNull();
    expect(contentAt("select 'unfinished", "select 'unfinished".length, -1)).toBeNull();
    expect(contentAt("select '''", "select ''".length, -1)).toBeNull();
    for (const needle of ["identifier", "123", "comment", "+"]) expect(contentAt(doc, doc.indexOf(needle))).toBeNull();
  });

  it("only overrides an unmodified left-button SQL double click", () => {
    const doc = "select 'alpha-beta'";
    const state = EditorState.create({ doc });
    const { view } = fakeView(state);
    const position = doc.indexOf("alpha");

    expect(createQueryEditorStringMouseSelection(view, eventAt(position))).not.toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(position, 1, { button: 1 }))).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(position, 1, { detail: 1 }))).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(position, 1, { detail: 3 }))).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(position, 1, { altKey: true }))).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(position), { composing: true })).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(position), { language: "text" })).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, eventAt(doc.indexOf("'")))).toBeNull();
  });

  it("skips the whole-document analysis for a double click on a table name", () => {
    const doc = "select 'hello world' from users;";
    const state = EditorState.create({ doc });
    const view = fakeView(state).view;
    const analyze = vi.spyOn(semanticSelectionRanges, "analyzeSqlSemanticSelectionRanges");

    expect(createQueryEditorStringMouseSelection(view, eventAt(doc.indexOf("users") + 2))).toBeNull();
    expect(analyze).not.toHaveBeenCalled();

    expect(createQueryEditorStringMouseSelection(view, eventAt(doc.indexOf("world") + 2))).not.toBeNull();
    expect(analyze).toHaveBeenCalled();

    analyze.mockRestore();
  });

  it("selects string content in editable and read-only states", () => {
    const doc = "select 'alpha-beta'";
    for (const readOnly of [false, true]) {
      const state = EditorState.create({ doc, extensions: [EditorState.readOnly.of(readOnly)] });
      const { view } = fakeView(state);
      const start = eventAt(doc.indexOf("alpha"));
      const style = createQueryEditorStringMouseSelection(view, start);

      expect(style).not.toBeNull();
      const selection = style?.get(start, false, false);
      expect(selection && doc.slice(selection.main.from, selection.main.to)).toBe("alpha-beta");
    }
  });

  it("preserves Shift extension and Mod-added ranges with the original main index", () => {
    const doc = "z select 'alpha-beta' tail";
    const initialSelection = EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(doc.length)], 0);
    const state = EditorState.create({ doc, selection: initialSelection, extensions: [EditorState.allowMultipleSelections.of(true)] });
    const start = eventAt(doc.indexOf("alpha"));

    const shiftStyle = createQueryEditorStringMouseSelection(fakeView(state).view, start);
    const extended = shiftStyle?.get(start, true, false);
    expect(extended?.ranges).toHaveLength(2);
    expect(extended?.mainIndex).toBe(0);
    expect(extended?.main.anchor).toBe(0);
    expect(extended?.main.to).toBe(doc.indexOf("' tail"));

    const modStyle = createQueryEditorStringMouseSelection(fakeView(state).view, start);
    const added = modStyle?.get(start, false, true);
    expect(added?.ranges).toHaveLength(3);
    expect(added?.ranges.map((range) => doc.slice(range.from, range.to))).toContain("alpha-beta");
  });

  it("extends a double-click drag by semantic string groups in both directions", () => {
    const doc = "'alpha-beta' + 'gamma-delta'";
    const state = EditorState.create({ doc });
    const alpha = eventAt(doc.indexOf("alpha"));
    const gamma = eventAt(doc.indexOf("gamma"));

    const forward = createQueryEditorStringMouseSelection(fakeView(state).view, alpha)?.get(gamma, false, false).main;
    expect(forward && doc.slice(forward.from, forward.to)).toBe("alpha-beta' + 'gamma-delta");
    expect(forward?.anchor).toBeLessThan(forward?.head ?? 0);

    const reverse = createQueryEditorStringMouseSelection(fakeView(state).view, gamma)?.get(alpha, false, false).main;
    expect(reverse && doc.slice(reverse.from, reverse.to)).toBe("alpha-beta' + 'gamma-delta");
    expect(reverse?.anchor).toBeGreaterThan(reverse?.head ?? Number.POSITIVE_INFINITY);
  });

  it("skips leading and trailing LIKE wildcards when double-clicking a string", () => {
    const cases: Array<{ doc: string; needle: string; expected: string }> = [
      { doc: "select '%识别通配符%'", needle: "识别通配符", expected: "识别通配符" },
      { doc: "select 'name' like '%foo%'", needle: "foo", expected: "foo" },
      { doc: "select '%leading'", needle: "leading", expected: "leading" },
      { doc: "select 'trailing_'", needle: "trailing", expected: "trailing" },
      { doc: "select '__both__'", needle: "both", expected: "both" },
      { doc: "select '%%multi%%'", needle: "multi", expected: "multi" },
    ];

    for (const value of cases) {
      const state = EditorState.create({ doc: value.doc });
      const start = eventAt(value.doc.indexOf(value.needle));
      const selection = createQueryEditorStringMouseSelection(fakeView(state).view, start)?.get(start, false, false);
      expect(selection && value.doc.slice(selection.main.from, selection.main.to)).toBe(value.expected);
    }
  });

  it("keeps a wildcard-only string intact so the double click still selects something", () => {
    const doc = "select '%%'";
    const state = EditorState.create({ doc });
    const start = eventAt(doc.indexOf("%%") + 1);
    const selection = createQueryEditorStringMouseSelection(fakeView(state).view, start)?.get(start, false, false);
    expect(selection && doc.slice(selection.main.from, selection.main.to)).toBe("%%");
  });

  it("returns null when the caller opted into plain word selection", () => {
    const doc = "EXEC sp_executesql N'SELECT * FROM my_table WHERE a = 1';";
    const state = EditorState.create({ doc });
    const view = fakeView(state).view;
    const insideString = eventAt(doc.indexOf("my_table"));
    const outsideString = eventAt(doc.indexOf("sp_executesql"));

    expect(createQueryEditorStringMouseSelection(view, insideString)).not.toBeNull();
    expect(createQueryEditorStringMouseSelection(view, insideString, { selectStringContent: false })).toBeNull();
    expect(createQueryEditorStringMouseSelection(view, outsideString, { selectStringContent: false })).toBeNull();
    // Explicitly asking for the historical behaviour keeps working.
    expect(createQueryEditorStringMouseSelection(view, insideString, { selectStringContent: true })).not.toBeNull();
  });

  it("trimSqlStringWildcardBoundaries shrinks past boundary wildcards only", () => {
    const doc = "%a_b%";
    expect(trimSqlStringWildcardBoundaries(doc, { from: 0, to: doc.length })).toEqual({ from: 1, to: 4 });
    // Inner underscore/percent are preserved; only the boundaries are trimmed.
    expect(doc.slice(1, 4)).toBe("a_b");
    // A range with no boundary wildcards is returned unchanged.
    expect(trimSqlStringWildcardBoundaries("abc", { from: 0, to: 3 })).toEqual({ from: 0, to: 3 });
  });

  it("does not treat PostgreSQL stored procedure or function bodies as string literal selections (#12966)", () => {
    const procedure = ["CREATE OR REPLACE PROCEDURE public.process_orders(p_status text)", " LANGUAGE plpgsql", "AS $procedure$", "BEGIN", "    UPDATE orders SET status = p_status WHERE active = true;", "    SELECT * FROM my_table;", "END;", "$procedure$;"].join("\n");

    const state = EditorState.create({ doc: procedure });
    const view = fakeView(state).view;

    // Double clicking on table name, variable, or statement inside the procedure body should not select the entire body.
    for (const needle of ["my_table", "orders", "p_status", "UPDATE", "SELECT"]) {
      const pos = procedure.indexOf(needle);
      expect(contentAt(procedure, pos, 1, { dialect: "postgres" })).toBeNull();
      expect(createQueryEditorStringMouseSelection(view, eventAt(pos), { dialect: "postgres" })).toBeNull();
    }
  });

  it("does not select procedural bodies in single-line procedures, functions, DO blocks, or multi-line strings (#12966)", () => {
    const cases: Array<{ doc: string; needle: string; options?: SqlSemanticSelectionOptions }> = [
      {
        doc: "CREATE PROCEDURE clear_logs() LANGUAGE sql AS $$ DELETE FROM app_logs; $$;",
        needle: "app_logs",
        options: { dialect: "postgres" },
      },
      {
        doc: "CREATE OR REPLACE FUNCTION get_user_count() RETURNS int LANGUAGE sql AS $$ SELECT count(*) FROM users; $$;",
        needle: "users",
        options: { dialect: "postgres" },
      },
      {
        doc: "DO $$\nBEGIN\n    PERFORM cleanup_temp_tables();\nEND;\n$$;",
        needle: "cleanup_temp_tables",
        options: { dialect: "postgres" },
      },
      {
        doc: "SELECT 'first line\nsecond line with my_table\nthird line';",
        needle: "my_table",
        options: { dialect: "postgres" },
      },
    ];

    for (const { doc, needle, options } of cases) {
      const pos = doc.indexOf(needle);
      const state = EditorState.create({ doc });
      const view = fakeView(state).view;
      expect(contentAt(doc, pos, 1, options)).toBeNull();
      expect(createQueryEditorStringMouseSelection(view, eventAt(pos), options)).toBeNull();
    }
  });
});
