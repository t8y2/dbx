// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { MySQL, sql } from "@codemirror/lang-sql";
import { describe, expect, it } from "vitest";
import { loadedSqlFormatterEngine } from "@/lib/sql/layout/internals";
import { createQueryEditorKeywordCaseOnTypeFilter } from "@/lib/editor/queryEditorKeywordCaseOnType";

// Deliberately does NOT preload the sql-formatter engine: this file pins the
// cold-start behavior (first keyword after launching the app, before the lazy
// import resolves). Vitest isolates module state per test file, so the engine
// stays unloaded here even when other specs load it.

function createColdState(doc: string) {
  const state = EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [sql({ dialect: MySQL }), EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
  });
  ensureSyntaxTree(state, state.doc.length, 2000);
  return state;
}

function typeSpace(state: EditorState) {
  return state.update({ ...state.replaceSelection(" "), userEvent: "input.type" }).state;
}

describe("typing-time keyword case before the formatter engine loads", () => {
  it("converts the first keyword from the syntax tree instead of dropping it", () => {
    expect(loadedSqlFormatterEngine()).toBeNull();
    expect(typeSpace(createColdState("select")).doc.toString()).toBe("SELECT ");
    expect(typeSpace(createColdState("select a from")).doc.toString()).toBe("select a FROM ");
    expect(typeSpace(createColdState("select a from t group by")).doc.toString()).toBe("select a from t group BY ");
  });

  it("keeps the same guards on the first keystrokes", () => {
    // The first test warms the engine import; these assertions hold on either
    // classifier because the filter routes both through the same guards.
    expect(typeSpace(createColdState("select mycol")).doc.toString()).toBe("select mycol ");
    expect(typeSpace(createColdState("t.select")).doc.toString()).toBe("t.select ");
    expect(typeSpace(createColdState("select 'select")).doc.toString()).toBe("select 'select ");
    expect(typeSpace(createColdState("-- select")).doc.toString()).toBe("-- select ");
    // The qualifier guard must see through comments before the engine resolves
    // too — the syntax-tree classifier sits behind the same check and the Lezer
    // tree keeps a comment-separated segment outside the CompositeIdentifier.
    expect(typeSpace(createColdState("t./* c */select")).doc.toString()).toBe("t./* c */select ");
    expect(typeSpace(createColdState("t. /* c */ select")).doc.toString()).toBe("t. /* c */ select ");
    // END is non-reserved in the MySQL family; the tree cannot tell a CASE
    // closer from a table name, so the cold start leaves it for the engine.
    expect(typeSpace(createColdState("select * from end")).doc.toString()).toBe("select * from end ");
    // Non-reserved clause words need the statement's token stream to tell a
    // keyword position from a table name, which the tree cannot provide.
    expect(typeSpace(createColdState("select * from commit")).doc.toString()).toBe("select * from commit ");
  });
});
