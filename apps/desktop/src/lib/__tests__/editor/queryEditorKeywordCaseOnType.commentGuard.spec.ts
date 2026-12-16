// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadEngine } from "@/lib/sql/layout/internals";
import { createQueryEditorKeywordCaseOnTypeFilter } from "@/lib/editor/queryEditorKeywordCaseOnType";
import type { SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import type { DatabaseType } from "@/types/database";

// Counts the guard's lexer passes. The filter's real classification also hits
// `tokenizeSqlSemantic` indirectly, so the counter is used only with a document
// that cannot produce a keyword replacement (the word is already upper case):
// then the only lexer call is the qualifier guard's.
const tokenizer = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/sql/semantic/tokens", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sql/semantic/tokens")>();
  return {
    ...actual,
    tokenizeSqlSemantic: (...args: Parameters<typeof actual.tokenizeSqlSemantic>) => {
      tokenizer.calls += 1;
      return actual.tokenizeSqlSemantic(...args);
    },
  };
});

beforeAll(async () => {
  await loadEngine();
});

function typeSpace(doc: string, cursor = doc.length, dialect: SqlFormatDialect = "mysql", databaseType: DatabaseType = "mysql") {
  const state = EditorState.create({
    doc,
    selection: { anchor: cursor },
    extensions: [EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => dialect, databaseType: () => databaseType }))],
  });
  return state.update({ ...state.replaceSelection(" "), userEvent: "input.type" }).state.doc.toString();
}

function longStatement(header: string, targetLength: number) {
  let sql = header;
  while (sql.length < targetLength) sql += "t.col, 'ab', count(*) as n, ";
  // The trailing word is already upper case, so no replacement is produced and
  // any lexer pass counted below belongs to the qualifier guard.
  return `${sql.slice(0, targetLength)}FROM`;
}

describe("qualifier guard and comments", () => {
  it("lets the lexed view override a dot that only exists inside a comment", () => {
    // The raw regexes see "...note." and would refuse; the lexed view knows the
    // dot is comment text.
    expect(typeSpace("select -- note.\nfrom")).toBe("select -- note.\nFROM ");
    expect(typeSpace("select /* note. */\nfrom")).toBe("select /* note. */\nFROM ");
    expect(typeSpace("select -- see t.col.\n  from")).toBe("select -- see t.col.\n  FROM ");
  });

  it("still refuses a segment behind a comment-wrapped qualifier dot", () => {
    expect(typeSpace("t./* c */select")).toBe("t./* c */select ");
    expect(typeSpace("t. -- c\n  select")).toBe("t. -- c\n  select ");
  });

  it("leaves the raw-text answers alone when no comment attaches to the word", () => {
    expect(typeSpace("t . select")).toBe("t . select ");
    expect(typeSpace("end.col", 3)).toBe("end .col");
  });

  it("does not lex a long statement whose only comment is far from the word", () => {
    // The comment sits at the top of an 8 KB statement; only trivia attached to
    // the word can hide its qualifier dot, so the guard must not scan it.
    const doc = longStatement("/* header note */ select ", 8 * 1024);
    tokenizer.calls = 0;
    const result = typeSpace(doc);
    expect(result).toBe(`${doc} `);
    expect(tokenizer.calls).toBe(0);
  });

  it("lexes when the comment sits right next to the word", () => {
    const base = longStatement("select ", 4 * 1024);
    const nearWord = `${base.slice(0, -4)}/* note */FROM`;
    tokenizer.calls = 0;
    expect(typeSpace(nearWord)).toBe(`${nearWord} `);
    expect(tokenizer.calls).toBeGreaterThan(0);
  });
});

describe("qualifier guard beyond the bounded trivia window", () => {
  // Longer than the guard's 4 KiB trivia bound, so the comment's opening marker
  // (or its whole text, for a line comment) sits outside the bounded tail.
  const huge = "x".repeat(5 * 1024);

  it("refuses a segment whose qualifier dot hides behind an over-bound block comment", () => {
    // The bounded tail only sees comment text and `*/`; the raw regexes would
    // read "not qualified" and turn the qualified segment into SELECT.
    const doc = `t./*${huge}*/select`;
    expect(typeSpace(doc)).toBe(`${doc} `);
  });

  it("refuses a segment whose qualifier dot hides behind an over-bound line comment", () => {
    // The `--` marker is outside the bounded tail, which holds only comment text
    // and the line break before the word.
    const doc = `t. -- ${huge}\nselect`;
    expect(typeSpace(doc)).toBe(`${doc} `);
  });

  it("still refuses when only a whitespace tail separates the dot from the word", () => {
    const doc = `t.${" ".repeat(5 * 1024)}select`;
    expect(typeSpace(doc)).toBe(`${doc} `);
  });

  it("refuses when the qualifier dot may sit past the lookahead bound", () => {
    // The space is typed inside `end /* … */ .col`: the comment swallows the
    // whole bounded lookahead, so the dot past it must not be dismissed.
    const doc = `end/*${huge}*/ .col`;
    expect(typeSpace(doc, 3)).toBe(`end /*${huge}*/ .col`);
  });

  it("fails closed when only comment text is visible past the lookahead bound", () => {
    // No dot exists at all, but the clipped tail ends inside the comment, so the
    // guard cannot prove that and leaves the keyword alone.
    const doc = `end/*${huge}*/`;
    expect(typeSpace(doc, 3)).toBe(`end /*${huge}*/`);
  });

  it("fails closed when the lookahead splits a block comment opener", () => {
    // The 4096th character after the word is the `/` of `/*`; the `*` sits just
    // past the bound, so no regex or marker scan can see the comment that hides
    // the `.col`.
    const doc = `end${" ".repeat(4094)}/* c */.col`;
    expect(typeSpace(doc, 3)).toBe(`end ${" ".repeat(4094)}/* c */.col`);
  });

  it("fails closed when the lookahead splits a line comment opener", () => {
    // Same split for `--`: the bound keeps the first `-` and cuts the second.
    const doc = `end${" ".repeat(4094)}-- c\n.col`;
    expect(typeSpace(doc, 3)).toBe(`end ${" ".repeat(4094)}-- c\n.col`);
  });

  it("still converts when an over-bound comment is not attached to the word", () => {
    const doc = `/*${huge}*/ select 1\nfrom`;
    expect(typeSpace(doc)).toBe(`/*${huge}*/ select 1\nFROM `);
  });
});

describe("qualifier guard and nested block comments", () => {
  // PostgreSQL, SQL Server and DuckDB nest block comments in their own lexers
  // while the guard's tokenizer ends a comment at the first closer; the guard
  // must fail closed instead of trusting that token stream.
  const nested = "t./* outer /* inner */ tail */select";

  it("refuses the qualified segment for nesting dialects", () => {
    expect(typeSpace(nested, nested.length, "postgres", "postgres")).toBe(`${nested} `);
    expect(typeSpace(nested, nested.length, "sqlserver", "sqlserver")).toBe(`${nested} `);
  });

  it("keeps the tokenizer's verdict for dialects that do not nest", () => {
    // MySQL ends the comment at the first closer, exactly like the guard's
    // tokenizer, so the remaining `tail */` is ordinary code and the keyword
    // still converts.
    expect(typeSpace(nested)).toBe("t./* outer /* inner */ tail */SELECT ");
  });

  it("refuses when a nested comment sits between the word and its dot", () => {
    const doc = "end /* outer /* inner */ tail */ .col";
    expect(typeSpace(doc, 3, "postgres", "postgres")).toBe(`end ${doc.slice(3)}`);
  });

  it("fails closed for duckdb, whose database lexer nests block comments", () => {
    // DBX classifies duckdb with the non-nesting generic `sql` grammar, but the
    // database itself nests: `t./* outer /* inner */ tail */select` is the
    // qualified segment `t.select` for DuckDB (verified against duckdb 1.3.2),
    // so the guard must not rewrite it.
    expect(typeSpace(nested, nested.length, "duckdb", "duckdb")).toBe(`${nested} `);
  });

  it("pins the nesting assumption to the installed sql-formatter dialects", async () => {
    const engine = await loadEngine();
    expect(engine).not.toBeNull();
    const nests = (language: string) => engine!.dialects[language]?.tokenizerOptions.nestedBlockComments === true;
    // NESTED_BLOCK_COMMENT_DIALECTS follows the databases' own lexers; these are
    // the sql-formatter grammars DBX classifies through:
    // postgres -> postgresql, sqlserver -> transactsql, duckdb -> generic `sql`.
    expect(nests("postgresql")).toBe(true);
    expect(nests("transactsql")).toBe(true);
    expect(nests("duckdb")).toBe(true);
    expect(nests("sql")).toBe(false);
    for (const language of ["mysql", "sqlite", "plsql", "clickhouse"]) {
      expect(nests(language)).toBe(false);
    }
  });
});
