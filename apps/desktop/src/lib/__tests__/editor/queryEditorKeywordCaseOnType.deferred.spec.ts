// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { StreamLanguage } from "@codemirror/language";
import { mySQL } from "@codemirror/legacy-modes/mode/sql";
import { describe, expect, it, vi } from "vitest";
import { createDeferredKeywordCaseQueue, createQueryEditorKeywordCaseOnTypeFilter, deferredKeywordReplacement, type PendingKeywordCase } from "@/lib/editor/queryEditorKeywordCaseOnType";
import type { SqlFormatterEngine } from "@/lib/sql/layout/internals";
import type { SqlKeywordCaseMode } from "@/lib/sql/sqlKeywordCase";
import type { SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import type { DatabaseType } from "@/types/database";

// Controls the engine import timing so "typed before the preload resolved" is
// reproducible. The real engine is still used as the resolved value; only its
// availability is gated.
const gate = vi.hoisted(() => ({
  current: null as unknown,
  resolve: null as ((engine: unknown) => void) | null,
  promise: null as Promise<unknown> | null,
  loadReal: null as (() => Promise<unknown>) | null,
}));

vi.mock("@/lib/sql/layout/internals", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sql/layout/internals")>();
  gate.loadReal = actual.loadEngine;
  gate.promise = new Promise((resolve) => {
    gate.resolve = resolve;
  });
  return {
    ...actual,
    loadedSqlFormatterEngine: () => gate.current,
    loadEngine: () => gate.promise,
  };
});

const pendingSelect = { word: "select", wordFrom: 0, wordEnd: 6, trigger: " ", dialect: "mysql", databaseType: "mysql", mode: "upper" } satisfies PendingKeywordCase;

/** The pending entry a trigger on the trailing `word ` (space already in `doc`) would capture. */
function pendingFor(doc: string, word = "select", mode: SqlKeywordCaseMode = "upper", dialect: SqlFormatDialect = "mysql", databaseType: DatabaseType = "mysql", trigger = " "): PendingKeywordCase {
  const wordFrom = doc.lastIndexOf(word);
  return { word, wordFrom, wordEnd: wordFrom + word.length, trigger, dialect, databaseType, mode };
}

function createView(pendings: PendingKeywordCase[]) {
  return new EditorView({
    state: EditorState.create({
      doc: "select",
      selection: { anchor: 6 },
      // StreamLanguage leaves the filter without a readable Keyword tree, which
      // forces the deferred path while the engine is gated.
      extensions: [
        history(),
        StreamLanguage.define(mySQL),
        EditorState.transactionFilter.of(
          createQueryEditorKeywordCaseOnTypeFilter({
            enabled: () => true,
            keywordCase: () => "upper",
            dialect: () => "mysql",
            databaseType: () => "mysql",
            onPending: (pending) => pendings.push(pending),
          }),
        ),
      ],
    }),
  });
}

function typeSpace(view: EditorView) {
  view.dispatch({ ...view.state.replaceSelection(" "), userEvent: "input.type" });
}

describe("typing-time keyword case while the preload is still pending", () => {
  it("captures the word and converts it once the engine resolves", async () => {
    const realEngine = (await gate.loadReal!()) as SqlFormatterEngine | null;
    expect(realEngine).not.toBeNull();

    const pendings: PendingKeywordCase[] = [];
    const view = createView(pendings);

    typeSpace(view);
    // No engine and no usable tree at this instant: the keyword is left alone…
    expect(view.state.doc.toString()).toBe("select ");
    // …but the trigger was captured for the moment the import resolves.
    expect(pendings).toHaveLength(1);
    expect(pendings[0]).toMatchObject({ word: "select", wordFrom: 0, wordEnd: 6, trigger: " " });

    gate.current = realEngine;
    gate.resolve!(realEngine);
    const replacement = deferredKeywordReplacement(view.state, pendings[0]!);
    expect(replacement).toEqual({ from: 0, to: 6, insert: "SELECT" });
    view.dispatch({ changes: replacement!, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("SELECT ");
    view.destroy();
  });

  it("is dropped when the user undoes the trigger", async () => {
    const realEngine = (await gate.loadReal!()) as SqlFormatterEngine | null;
    const pendings: PendingKeywordCase[] = [];
    const view = createView(pendings);

    // Simulate the preload still being in flight for this trigger.
    gate.current = null;
    typeSpace(view);
    expect(pendings).toHaveLength(1);

    undo(view);
    expect(view.state.doc.toString()).toBe("select");
    // The typed boundary is gone, so even an already-queued conversion refuses.
    gate.current = realEngine;
    expect(deferredKeywordReplacement(view.state, pendings[0]!)).toBeNull();
    expect(view.state.doc.toString()).toBe("select");
    view.destroy();
  });

  it("still applies after the user keeps typing past the trigger", async () => {
    const realEngine = (await gate.loadReal!()) as SqlFormatterEngine | null;
    const pendings: PendingKeywordCase[] = [];
    const view = createView(pendings);

    gate.current = null;
    typeSpace(view);
    view.dispatch({ ...view.state.replaceSelection("f"), userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("select f");

    gate.current = realEngine;
    expect(deferredKeywordReplacement(view.state, pendings[0]!)).toEqual({ from: 0, to: 6, insert: "SELECT" });
    view.destroy();
  });

  it("never rewrites when the document moved on", async () => {
    gate.current = (await gate.loadReal!()) as SqlFormatterEngine | null;

    // The word grew into a longer identifier.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "selectx " }), pendingSelect)).toBeNull();
    // The word was edited.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "sele " }), pendingSelect)).toBeNull();
    // The trigger was removed (e.g. backspace) — the boundary the user typed is gone.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "select" }), pendingSelect)).toBeNull();
    // Still a keyword and untouched: converts.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "select " }), pendingSelect)).toEqual({ from: 0, to: 6, insert: "SELECT" });
  });

  it("re-checks the qualifier guard against the live document", async () => {
    gate.current = (await gate.loadReal!()) as SqlFormatterEngine | null;

    // SQL allows whitespace around a qualifier dot, and the lexer still calls
    // the segment after it a keyword, so the guard must look past whitespace.
    for (const doc of ["t.select ", "t .select ", "t. select ", "t . select ", "db . select ", "t .\n  select "]) {
      expect(deferredKeywordReplacement(EditorState.create({ doc }), pendingFor(doc))).toBeNull();
    }
    // Comments are whitespace to the grammar too, so a segment behind a
    // comment-wrapped dot is still qualified.
    for (const doc of ["t./* c */select ", "t. /* c */ select ", "t. -- c\n  select ", "t. # c\n  select ", "t /* c */ . select "]) {
      expect(deferredKeywordReplacement(EditorState.create({ doc }), pendingFor(doc))).toBeNull();
    }
    // A dot after the typed trigger: the space was inserted inside `end.col`.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "end .col" }), pendingFor("end ", "end"))).toBeNull();
    // …including when a comment sits between the word and its dot.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "end /*c*/.col" }), pendingFor("end /*c*/.col", "end"))).toBeNull();
    // A comment elsewhere must not suppress a real conversion.
    for (const doc of ["SELECT t . select  /* note. */ FROM t", "/* note. */ select  .col", "/* note. */ select  /* note. */ .col"]) {
      expect(deferredKeywordReplacement(EditorState.create({ doc }), pendingFor(doc))).toBeNull();
    }
    expect(deferredKeywordReplacement(EditorState.create({ doc: "select /* t.col */ a from " }), pendingFor("select /* t.col */ a from "))).toEqual({ from: 0, to: 6, insert: "SELECT" });
    // Comments do not turn a decimal literal dot into a qualifier.
    expect(deferredKeywordReplacement(EditorState.create({ doc: "select /* c */ .5" }), pendingFor("select /* c */ .5"))).toEqual({ from: 0, to: 6, insert: "SELECT" });
    // A comment longer than the guard's bounds still hides the qualifier dot on
    // either side; the guard must fail closed rather than trust the clipped view.
    const huge = "x".repeat(5 * 1024);
    expect(deferredKeywordReplacement(EditorState.create({ doc: `t./*${huge}*/select ` }), pendingFor(`t./*${huge}*/select `))).toBeNull();
    expect(deferredKeywordReplacement(EditorState.create({ doc: `end /*${huge}*/ .col` }), pendingFor("end ", "end"))).toBeNull();
    // The lookahead bound can also split a comment opener in half (`/` + `*`,
    // `-` + `-`); the visible half must not dismiss the dot behind the comment.
    expect(deferredKeywordReplacement(EditorState.create({ doc: `end ${" ".repeat(4094)}/* c */.col` }), pendingFor("end ", "end"))).toBeNull();
    expect(deferredKeywordReplacement(EditorState.create({ doc: `end ${" ".repeat(4094)}-- c\n.col` }), pendingFor("end ", "end"))).toBeNull();
  });

  it("fails closed for nested block comments in nesting dialects", async () => {
    gate.current = (await gate.loadReal!()) as SqlFormatterEngine | null;

    // PostgreSQL and SQL Server nest block comments, so `select` sits behind a
    // fully closed outer comment; the guard's tokenizer ends at the inner closer
    // and must not be trusted.
    const nested = "t./* outer /* inner */ tail */select ";
    expect(deferredKeywordReplacement(EditorState.create({ doc: nested }), pendingFor(nested, "select", "upper", "postgres", "postgres"))).toBeNull();
    expect(deferredKeywordReplacement(EditorState.create({ doc: nested }), pendingFor(nested, "select", "upper", "sqlserver", "sqlserver"))).toBeNull();
    // MySQL does not nest; its formatter agrees with the guard's tokenizer, so
    // the conversion still applies.
    const wordFrom = nested.lastIndexOf("select");
    expect(deferredKeywordReplacement(EditorState.create({ doc: nested }), pendingFor(nested))).toEqual({ from: wordFrom, to: wordFrom + 6, insert: "SELECT" });

    // Same fallback when the nested comment sits between the word and its dot.
    const nestedAfter = "end /* outer /* inner */ tail */ .col";
    expect(deferredKeywordReplacement(EditorState.create({ doc: nestedAfter }), pendingFor("end ", "end", "upper", "postgres", "postgres"))).toBeNull();
  });

  it("keeps non-reserved keywords that name objects", async () => {
    gate.current = (await gate.loadReal!()) as SqlFormatterEngine | null;

    // END is non-reserved in MySQL: without a CASE it is a table name.
    const tableDoc = "select * from end ";
    expect(deferredKeywordReplacement(EditorState.create({ doc: tableDoc }), pendingFor(tableDoc, "end"))).toBeNull();
    // A CASE closer still converts.
    const caseDoc = "select case when a then b end ";
    const caseEnd = caseDoc.lastIndexOf("end");
    expect(deferredKeywordReplacement(EditorState.create({ doc: caseDoc }), pendingFor(caseDoc, "end"))).toEqual({ from: caseEnd, to: caseEnd + 3, insert: "END" });

    // The typed `(` makes MySQL's `set` the data type, not the SET keyword.
    const setDoc = "CREATE TABLE t (status set(";
    expect(deferredKeywordReplacement(EditorState.create({ doc: setDoc }), pendingFor(setDoc, "set", "upper", "mysql", "mysql", "("))).toBeNull();
  });

  it("keeps non-reserved clause words unless the word is in a keyword position", async () => {
    gate.current = (await gate.loadReal!()) as SqlFormatterEngine | null;

    // After FROM an unquoted occurrence is a table name, not COMMIT.
    const tableDoc = "select * from commit ";
    expect(deferredKeywordReplacement(EditorState.create({ doc: tableDoc }), pendingFor(tableDoc, "commit"))).toBeNull();
    // The statement keyword itself still converts.
    const statementDoc = "commit ";
    expect(deferredKeywordReplacement(EditorState.create({ doc: statementDoc }), pendingFor(statementDoc, "commit"))).toEqual({ from: 0, to: 6, insert: "COMMIT" });

    // The text right of the caret participates: the `(` that was already there
    // when the space was inserted keeps `set` the data type.
    const setDoc = "CREATE TABLE t (status set ('a', 'b'))";
    const setFrom = setDoc.lastIndexOf("set");
    expect(deferredKeywordReplacement(EditorState.create({ doc: setDoc }), { word: "set", wordFrom: setFrom, wordEnd: setFrom + 3, trigger: " ", dialect: "mysql", databaseType: "mysql", mode: "upper" })).toBeNull();

    // An END table name inside a CASE is behind an unclosed parenthesis.
    const caseDoc = "select case when exists (select 1 from end) then 1 else 0 end ";
    const identifierEnd = caseDoc.indexOf("from end") + "from end".length;
    expect(deferredKeywordReplacement(EditorState.create({ doc: caseDoc }), { word: "end", wordFrom: identifierEnd - 3, wordEnd: identifierEnd, trigger: ")", dialect: "mysql", databaseType: "mysql", mode: "upper" })).toBeNull();
    // The real closer still converts.
    const closerFrom = caseDoc.lastIndexOf("end");
    expect(deferredKeywordReplacement(EditorState.create({ doc: caseDoc }), pendingFor(caseDoc, "end"))).toEqual({ from: closerFrom, to: closerFrom + 3, insert: "END" });
  });

  it("queue applies on resolution and cancelAll drops an in-flight entry", async () => {
    gate.current = (await gate.loadReal!()) as SqlFormatterEngine | null;
    const dispatched: unknown[] = [];
    const queue = createDeferredKeywordCaseQueue({
      isEnabled: () => true,
      keywordCase: () => "upper",
      dialect: () => "mysql",
      getState: () => EditorState.create({ doc: "select " }),
      dispatch: (replacement) => dispatched.push(replacement),
    });

    queue.enqueue(pendingSelect);
    await vi.waitFor(() => expect(dispatched).toEqual([{ from: 0, to: 6, insert: "SELECT" }]));

    // An undo/redo that lands before the promise callback must drop the entry.
    dispatched.length = 0;
    queue.enqueue(pendingSelect);
    queue.cancelAll();
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatched).toEqual([]);
  });

  it("drops a queued entry when the preference changed while the import was pending", async () => {
    const realEngine = (await gate.loadReal!()) as SqlFormatterEngine | null;
    gate.current = realEngine;
    gate.resolve?.(realEngine);
    const dispatched: unknown[] = [];
    let mode: SqlKeywordCaseMode | "preserve" = "upper";
    let dialect: SqlFormatDialect = "mysql";
    const queue = createDeferredKeywordCaseQueue({
      isEnabled: () => true,
      keywordCase: () => mode,
      dialect: () => dialect,
      getState: () => EditorState.create({ doc: "select " }),
      dispatch: (replacement) => dispatched.push(replacement),
    });

    // The entry captured upper/mysql; the live setting no longer matches it.
    mode = "lower";
    queue.enqueue(pendingSelect);
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatched).toEqual([]);

    mode = "upper";
    dialect = "postgresql";
    queue.enqueue(pendingSelect);
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatched).toEqual([]);
  });
});
