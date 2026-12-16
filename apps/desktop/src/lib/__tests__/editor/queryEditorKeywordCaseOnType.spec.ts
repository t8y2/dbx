// @vitest-environment happy-dom
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree, StreamLanguage } from "@codemirror/language";
import { MySQL, sql } from "@codemirror/lang-sql";
import { mySQL } from "@codemirror/legacy-modes/mode/sql";
import { beforeAll, describe, expect, it } from "vitest";
import { loadEngine } from "@/lib/sql/layout/internals";
import { casedKeywordFromSyntaxTree, createQueryEditorKeywordCaseOnTypeFilter, type QueryEditorKeywordCaseOnTypeOptions } from "@/lib/editor/queryEditorKeywordCaseOnType";

beforeAll(async () => {
  // The filter classifies synchronously and skips until the engine is imported.
  await loadEngine();
});

function createState(doc: string, options: Partial<QueryEditorKeywordCaseOnTypeOptions> = {}, selection: EditorSelection | number = doc.length, readOnly = false) {
  const filterOptions: QueryEditorKeywordCaseOnTypeOptions = {
    enabled: () => true,
    keywordCase: () => "upper",
    dialect: () => "mysql",
    databaseType: () => "mysql",
    ...options,
  };
  return EditorState.create({
    doc,
    selection: typeof selection === "number" ? { anchor: selection } : selection,
    extensions: [EditorState.allowMultipleSelections.of(true), readOnly ? EditorState.readOnly.of(true) : [], EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter(filterOptions))],
  });
}

function typeText(state: EditorState, text: string, userEvent = "input.type") {
  // Mirrors real typing: replaces the selection (if any) and carries a caret
  // after the inserted text.
  return state.update({ ...state.replaceSelection(text), userEvent }).state;
}

/**
 * The production editor mounts @codemirror/lang-sql, so the statement window and
 * the lexical context come from the syntax tree rather than the scanner
 * fallback the other tests exercise (no language mounted there).
 */
function createTreeState(doc: string) {
  const state = EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [sql({ dialect: MySQL }), EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
  });
  // Let the background parser catch up so the tree-backed window resolves.
  ensureSyntaxTree(state, state.doc.length, 2000);
  return state;
}

describe("queryEditorKeywordCaseOnType", () => {
  it("re-cases the keyword before a typed space", () => {
    expect(typeText(createState("select"), " ").doc.toString()).toBe("SELECT ");
    // Only the word being finished converts; `select` was converted when its own space was typed.
    expect(typeText(createState("select a from"), " ").doc.toString()).toBe("select a FROM ");
  });

  it("honors the lower mode", () => {
    expect(typeText(createState("SELECT a FROM", { keywordCase: () => "lower" }), " ").doc.toString()).toBe("SELECT a from ");
  });

  it("also converts on punctuation and line breaks", () => {
    expect(typeText(createState("select a from"), ",").doc.toString()).toBe("select a FROM,");
    expect(typeText(createState("select"), "\n").doc.toString()).toBe("SELECT\n");
  });

  it("keeps the keyword when the setting is disabled or the mode is preserve", () => {
    expect(typeText(createState("select", { enabled: () => false }), " ").doc.toString()).toBe("select ");
    expect(typeText(createState("select", { keywordCase: () => "preserve" }), " ").doc.toString()).toBe("select ");
  });

  it("leaves read-only editors alone", () => {
    expect(typeText(createState("select", {}, undefined, true), " ").doc.toString()).toBe("select ");
  });

  it("leaves selections, multi-cursor and pasted text alone", () => {
    // Typing over a selection replaces it; the replacement must not re-case anything.
    expect(typeText(createState("select", {}, { anchor: 0, head: 6 }), " ").doc.toString()).toBe(" ");
    const multi = EditorState.create({
      doc: "select",
      selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(6)], 1),
      extensions: [EditorState.allowMultipleSelections.of(true), EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
    });
    // Both cursors get the space; neither keyword-looking word is converted.
    expect(typeText(multi, " ").doc.toString()).toBe(" select ");
    expect(typeText(createState("select"), " ", "input.paste").doc.toString()).toBe("select ");
    expect(typeText(createState("select"), " ", "input.type.compose").doc.toString()).toBe("select ");
  });

  it("does not convert inside strings, comments or quoted identifiers", () => {
    expect(typeText(createState("select 'select"), " ").doc.toString()).toBe("select 'select ");
    expect(typeText(createState("-- select"), " ").doc.toString()).toBe("-- select ");
    expect(typeText(createState('"select'), " ").doc.toString()).toBe('"select ');
    expect(typeText(createState("`select"), " ").doc.toString()).toBe("`select ");
  });

  it("does not convert a qualified segment or the qualifier before a typed dot", () => {
    expect(typeText(createState("t.select"), " ").doc.toString()).toBe("t.select ");
    expect(typeText(createState("select"), ".").doc.toString()).toBe("select.");
  });

  it("does not convert a qualified segment separated from the dot by whitespace", () => {
    // SQL allows whitespace around a qualifier dot, and sql-formatter's lexer
    // still classifies the segment after it as a keyword (RESERVED_SELECT).
    expect(typeText(createState("t .select"), " ").doc.toString()).toBe("t .select ");
    expect(typeText(createState("t. select"), " ").doc.toString()).toBe("t. select ");
    expect(typeText(createState("t . select"), " ").doc.toString()).toBe("t . select ");
    expect(typeText(createState("db . select"), " ").doc.toString()).toBe("db . select ");
    expect(typeText(createState("t .\n  select"), " ").doc.toString()).toBe("t .\n  select ");
    // The newline command inserts the break and the indent in one edit.
    expect(typeText(createState("t.\nselect"), "\n  ").doc.toString()).toBe("t.\nselect\n  ");
  });

  it("honors the whitespace-separated qualifier guard in lower mode", () => {
    expect(typeText(createState("t . SELECT", { keywordCase: () => "lower" }), " ").doc.toString()).toBe("t . SELECT ");
  });

  it("does not convert a qualified segment separated from the dot by a comment", () => {
    // A comment is whitespace to the grammar: the segment is still qualified,
    // while sql-formatter's lexer still classifies it as a keyword.
    expect(typeText(createState("t./* c */select"), " ").doc.toString()).toBe("t./* c */select ");
    expect(typeText(createState("t. /* c */ select"), " ").doc.toString()).toBe("t. /* c */ select ");
    expect(typeText(createState("t. -- c\n  select"), " ").doc.toString()).toBe("t. -- c\n  select ");
    expect(typeText(createState("t. # c\n  select"), " ").doc.toString()).toBe("t. # c\n  select ");
    expect(typeText(createState("t /* c */ . /* d */ select"), " ").doc.toString()).toBe("t /* c */ . /* d */ select ");
    expect(typeText(createState("db. /* c */ SELECT", { keywordCase: () => "lower" }), " ").doc.toString()).toBe("db. /* c */ SELECT ");
  });

  it("reads the qualifier dot past comment text that would confuse a raw scan", () => {
    // The dot sits inside the line comment's own text; only a lexed view can
    // tell the qualifier dot from it.
    expect(typeText(createState("t. -- see notes.md\nselect"), " ").doc.toString()).toBe("t. -- see notes.md\nselect ");
    // A quote or comment marker inside the comment must not desync the scan.
    expect(typeText(createState("t. /* it's a */ select"), " ").doc.toString()).toBe("t. /* it's a */ select ");
    expect(typeText(createState("t. /*x*/ /*y*/ select"), " ").doc.toString()).toBe("t. /*x*/ /*y*/ select ");
  });

  it("does not convert a qualifier when the comment and the dot follow the word", () => {
    // Editing an existing `end/*c*/.col`: the space lands between the word and
    // its comment-wrapped dot, and `END` would change an identifier.
    expect(typeText(createState("end/*c*/.col", {}, 3), " ").doc.toString()).toBe("end /*c*/.col");
    expect(typeText(createState("end /* c */ .col", {}, 3), " ").doc.toString()).toBe("end  /* c */ .col");
  });

  it("still converts around comments that do not qualify the word", () => {
    // The comment does not sit between the word and a dot, so it must not
    // accidentally suppress the conversion.
    expect(typeText(createState("select /* note */ a from"), " ").doc.toString()).toBe("select /* note */ a FROM ");
    expect(typeText(createState("/* note */ select"), " ").doc.toString()).toBe("/* note */ SELECT ");
    // A dot inside the comment (or a string) is not a qualifier dot.
    expect(typeText(createState("select /* t.col */ a from"), " ").doc.toString()).toBe("select /* t.col */ a FROM ");
    expect(typeText(createState("select 'a.b' , a from"), " ").doc.toString()).toBe("select 'a.b' , a FROM ");
    // A comment-masked dot before a digit is still a decimal literal.
    expect(typeText(createState("select/* c */ .5", {}, 6), " ").doc.toString()).toBe("SELECT /* c */ .5");
  });

  it("checks both sides independently when comments contain dots", () => {
    for (const doc of ["SELECT t . select /* note. */ FROM t", "/* note. */ select .col", "/* note. */ select /* note. */ .col"]) {
      const cursor = doc.indexOf("select") + 6;
      expect(typeText(createState(doc, {}, cursor), " ").doc.toString()).toBe(`${doc.slice(0, cursor)} ${doc.slice(cursor)}`);
    }
  });

  it("does not convert a qualifier when the dot already follows the word", () => {
    // Editing an existing `end.col`: the space goes between the word and its
    // dot, and `END` would be a semantic change to an identifier.
    expect(typeText(createState("end.col", {}, 3), " ").doc.toString()).toBe("end .col");
  });

  it("still converts a keyword after a dot that belongs to an earlier statement", () => {
    expect(typeText(createState("select t.col from t; select"), " ").doc.toString()).toBe("select t.col from t; SELECT ");
  });

  it("keeps converting the keyword before a leading-dot decimal literal", () => {
    // `select .5` is a keyword plus a NUMBER token, not a qualified segment.
    expect(typeText(createState("select .5", {}, 6), " ").doc.toString()).toBe("SELECT  .5");
  });

  it("only touches keywords, not identifiers, functions or already-cased words", () => {
    expect(typeText(createState("select mycol"), " ").doc.toString()).toBe("select mycol ");
    expect(typeText(createState("select count"), " ").doc.toString()).toBe("select count ");
    expect(typeText(createState("SELECT"), " ").doc.toString()).toBe("SELECT ");
    expect(typeText(createState("select"), "x").doc.toString()).toBe("selectx");
  });

  it("does not recase a non-reserved keyword used as an identifier", () => {
    // MySQL's END is non-reserved: `from end` names a table, and a case-sensitive
    // `lower_case_table_names=0` server would look for a different table after
    // the rewrite.
    expect(typeText(createState("select * from end"), " ").doc.toString()).toBe("select * from end ");
    expect(typeText(createState("create table end (id int)", {}, 16), " ").doc.toString()).toBe("create table end  (id int)");
    // The closer of a CASE is still a keyword.
    expect(typeText(createState("select case when a then b end"), " ").doc.toString()).toBe("select case when a then b END ");
  });

  it("classifies with the just-typed character as context", () => {
    // The `(` makes MySQL's `set` the SET data type; the formatter leaves data
    // types to dataTypeCase, so the typing path must not rewrite it either.
    expect(typeText(createState("CREATE TABLE t (status set"), "(").doc.toString()).toBe("CREATE TABLE t (status set(");
    // A real SET statement still converts.
    expect(typeText(createState("set"), " ").doc.toString()).toBe("SET ");
  });

  it("classifies with text already to the right of the caret", () => {
    // A space inserted inside an existing `set(...)`: the `(` after the caret
    // still makes this the SET data type.
    const doc = "CREATE TABLE t (status set('a', 'b'))";
    const cursor = doc.indexOf("set") + "set".length;
    expect(typeText(createState(doc, {}, cursor), " ").doc.toString()).toBe("CREATE TABLE t (status set ('a', 'b'))");
  });

  it("keeps non-reserved clause words used as identifiers", () => {
    // MySQL accepts them unquoted as table names; the raw lexer types them as
    // clause keywords, so only a keyword position may convert.
    expect(typeText(createState("select * from commit"), " ").doc.toString()).toBe("select * from commit ");
    expect(typeText(createState("select * from rollback"), " ").doc.toString()).toBe("select * from rollback ");
    // The statement keyword itself still converts.
    expect(typeText(createState("commit"), " ").doc.toString()).toBe("COMMIT ");
    // `truncate(` in an expression is a function call, not the statement.
    expect(typeText(createState("select truncate"), "(").doc.toString()).toBe("select truncate(");
  });

  it("does not recase an END identifier inside a CASE expression", () => {
    const doc = "select case when exists (select 1 from end) then 1 else 0 end";
    const identifierEnd = doc.indexOf("from end") + "from end".length;
    // The table name sits behind an unclosed parenthesis, so the CASE outside
    // it cannot be its closer.
    expect(typeText(createState(doc, {}, identifierEnd), " ").doc.toString()).toBe(`${doc.slice(0, identifierEnd)} ${doc.slice(identifierEnd)}`);
    // The real closer still converts.
    expect(typeText(createState(doc), " ").doc.toString()).toBe("select case when exists (select 1 from end) then 1 else 0 END ");
    // A CASE inside an unclosed parenthesis still closes normally.
    expect(typeText(createState("select coalesce(case when a then b end"), " ").doc.toString()).toBe("select coalesce(case when a then b END ");
  });

  it("re-cases only the last word of a multi-word clause", () => {
    expect(typeText(createState("select a from t group by"), " ").doc.toString()).toBe("select a from t group BY ");
  });

  it("works on a later statement without re-casing earlier ones", () => {
    const doc = "select 1;\nselect";
    expect(typeText(createState(doc), " ").doc.toString()).toBe("select 1;\nSELECT ");
  });

  it("does nothing for a dialect with no SQL grammar", () => {
    expect(typeText(createState("select", { dialect: () => "cypher" }), " ").doc.toString()).toBe("select ");
  });

  it("classifies from the engine in large documents that use the StreamLanguage tokenizer", () => {
    const state = EditorState.create({
      doc: "select a from",
      selection: { anchor: 13 },
      extensions: [StreamLanguage.define(mySQL), EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
    });
    expect(typeText(state, " ").doc.toString()).toBe("select a FROM ");
  });

  it("does not depend on a parsed syntax tree once the engine is loaded", () => {
    // No ensureSyntaxTree call here: an unparsed tree must not cost the conversion.
    const state = EditorState.create({
      doc: "select",
      selection: { anchor: 6 },
      extensions: [sql({ dialect: MySQL }), EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
    });
    expect(typeText(state, " ").doc.toString()).toBe("SELECT ");
  });

  it("leaves oversized statement windows alone", () => {
    const doc = `select ${"x,".repeat(9000)}from`;
    expect(doc.length).toBeGreaterThan(16 * 1024);
    expect(typeText(createState(doc), " ").doc.toString()).toBe(`${doc} `);
  });

  it("resolves the window and the lexical context from the SQL syntax tree when the grammar is mounted", () => {
    expect(typeText(createTreeState("select a from"), " ").doc.toString()).toBe("select a FROM ");
    expect(typeText(createTreeState("select 'select"), " ").doc.toString()).toBe("select 'select ");
    expect(typeText(createTreeState("-- select"), " ").doc.toString()).toBe("-- select ");
    expect(typeText(createTreeState("t . select"), " ").doc.toString()).toBe("t . select ");
    // The Lezer tree keeps a comment-separated segment outside the
    // CompositeIdentifier, so the text-level guard is what protects it.
    expect(typeText(createTreeState("t./* c */select"), " ").doc.toString()).toBe("t./* c */select ");
    expect(typeText(createTreeState("t. -- c\n  select"), " ").doc.toString()).toBe("t. -- c\n  select ");
  });

  it("never reprocesses a replacement transaction", () => {
    // The SQL Server space branch dispatches a range replacement (keyword plus
    // space); only a pure typed insertion may be processed here.
    const state = createState("select", {}, 5);
    expect(state.update({ changes: { from: 0, to: 5, insert: " " }, userEvent: "input.type" }).state.doc.toString()).toBe(" t");
  });

  it("classifies directly from the syntax tree for the cold-start fallback", () => {
    const treeState = createTreeState("select");
    expect(casedKeywordFromSyntaxTree(treeState, 0, 6, "upper")).toEqual({ from: 0, to: 6, insert: "SELECT" });
    expect(casedKeywordFromSyntaxTree(treeState, 0, 6, "lower")).toBeNull();
    const identifier = createTreeState("select mycol");
    expect(casedKeywordFromSyntaxTree(identifier, 7, 12, "upper")).toBeNull();
    // Without the Lezer grammar mounted the tree has no Keyword nodes to trust.
    expect(casedKeywordFromSyntaxTree(EditorState.create({ doc: "select" }), 0, 6, "upper")).toBeNull();
  });

  it("keeps the conversion and the typed character in one undo step", () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "select",
        selection: { anchor: 6 },
        extensions: [history(), EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
      }),
    });
    view.dispatch({ changes: { from: 6, insert: " " }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("SELECT ");
    expect(view.state.selection.main.head).toBe(7);
    undo(view);
    expect(view.state.doc.toString()).toBe("select");
    view.destroy();
  });
});
