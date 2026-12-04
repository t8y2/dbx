// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadEngine } from "@/lib/sql/layout/internals";
import { createQueryEditorKeywordCaseOnTypeFilter } from "@/lib/editor/queryEditorKeywordCaseOnType";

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

function typeSpace(doc: string, cursor = doc.length) {
  const state = EditorState.create({
    doc,
    selection: { anchor: cursor },
    extensions: [EditorState.transactionFilter.of(createQueryEditorKeywordCaseOnTypeFilter({ enabled: () => true, keywordCase: () => "upper", dialect: () => "mysql", databaseType: () => "mysql" }))],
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
