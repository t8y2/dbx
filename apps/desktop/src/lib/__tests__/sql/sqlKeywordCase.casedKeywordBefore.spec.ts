import { beforeAll, describe, expect, it } from "vitest";
import { loadEngine } from "@/lib/sql/layout/internals";
import { casedKeywordBefore } from "@/lib/sql/sqlKeywordCase";

beforeAll(async () => {
  // The classifier is synchronous by design; typing-path callers only get a
  // result once the formatter engine has been imported.
  await loadEngine();
});

describe("casedKeywordBefore", () => {
  it("re-cases the keyword that ends the text", () => {
    expect(casedKeywordBefore("select", "mysql", "upper")).toEqual({ from: 0, to: 6, insert: "SELECT" });
    expect(casedKeywordBefore("SELECT a FROM", "mysql", "lower")).toEqual({ from: 9, to: 13, insert: "from" });
  });

  it("reports the range of the word only, for the caller to dispatch", () => {
    expect(casedKeywordBefore("select a from t where", "postgres", "upper")).toEqual({ from: 16, to: 21, insert: "WHERE" });
  });

  it("returns null when the trailing word already has the requested case", () => {
    expect(casedKeywordBefore("SELECT", "mysql", "upper")).toBeNull();
    expect(casedKeywordBefore("select", "mysql", "lower")).toBeNull();
  });

  it("leaves ordinary identifiers alone", () => {
    expect(casedKeywordBefore("select mycol", "mysql", "upper")).toBeNull();
    expect(casedKeywordBefore("select sel", "mysql", "upper")).toBeNull();
  });

  it("does not touch function names or data types", () => {
    // Same contract as the toolbar toggle: those follow functionCase/dataTypeCase.
    expect(casedKeywordBefore("select count", "mysql", "upper")).toBeNull();
    expect(casedKeywordBefore("select cast(a as int", "mysql", "upper")).toBeNull();
  });

  it("re-cases only the last word of a multi-word clause", () => {
    // The earlier words were converted when their own boundary was typed.
    const text = "select a from t group by";
    const replacement = casedKeywordBefore(text, "mysql", "upper");
    expect(replacement).toEqual({ from: text.length - 2, to: text.length, insert: "BY" });
  });

  it("declines input the lexer rejects instead of guessing", () => {
    // An unclosed string literal is a normal mid-typing state.
    expect(casedKeywordBefore("select 'unclosed from", "postgres", "upper")).toBeNull();
  });

  it("returns null for a dialect with no SQL grammar", () => {
    expect(casedKeywordBefore("select", "cypher", "upper")).toBeNull();
  });

  it("returns null for empty text", () => {
    expect(casedKeywordBefore("", "mysql", "upper")).toBeNull();
  });

  it("does not recase END used as an identifier", () => {
    // END is non-reserved in the MySQL family: `from end` names a table, and a
    // `lower_case_table_names=0` server treats `END` as a different table.
    expect(casedKeywordBefore("select * from end", "mysql", "upper")).toBeNull();
    expect(casedKeywordBefore("create table end", "mysql", "upper")).toBeNull();
  });

  it("does not recase an END identifier inside a CASE expression", () => {
    // The table name in the subquery sits behind an unclosed parenthesis, so
    // the CASE outside it cannot be its closer.
    expect(casedKeywordBefore("select case when exists (select 1 from end", "mysql", "upper")).toBeNull();
    // An END directly after WHEN or an operator completes no expression.
    expect(casedKeywordBefore("select case when end", "mysql", "upper")).toBeNull();
    expect(casedKeywordBefore("select case when a > end", "mysql", "upper")).toBeNull();
  });

  it("still recases the END that closes a CASE", () => {
    const text = "select case when a then b end";
    const from = text.lastIndexOf("end");
    expect(casedKeywordBefore(text, "mysql", "upper")).toEqual({ from, to: from + 3, insert: "END" });
  });

  it("recases the CASE closer even with END identifiers inside the CASE", () => {
    const text = "select case when end > 1 then end else 0 end";
    const from = text.length - 3;
    expect(casedKeywordBefore(text, "mysql", "upper")).toEqual({ from, to: text.length, insert: "END" });
  });

  it("recases a CASE closer inside a parenthesized expression", () => {
    // The unclosed `(` encloses both the CASE and its END, so it is not a
    // boundary between them.
    const text = "select coalesce(case when a then b end";
    const from = text.length - 3;
    expect(casedKeywordBefore(text, "mysql", "upper")).toEqual({ from, to: text.length, insert: "END" });
  });

  it("does not recase non-reserved clause words used as identifiers", () => {
    // MySQL accepts these unquoted as table or column names while the lexer
    // still types them as clause keywords.
    for (const word of ["commit", "rollback", "truncate", "savepoint", "offset"]) {
      expect(casedKeywordBefore(`select * from ${word}`, "mysql", "upper")).toBeNull();
    }
    expect(casedKeywordBefore("select a, commit", "mysql", "upper")).toBeNull();
    expect(casedKeywordBefore("select commit", "mysql", "upper")).toBeNull();
    // `truncate(` in an expression is a function call, not the statement.
    expect(casedKeywordBefore("select truncate", "mysql", "upper", "(")).toBeNull();
  });

  it("still recases non-reserved clause words in keyword positions", () => {
    expect(casedKeywordBefore("commit", "mysql", "upper")).toEqual({ from: 0, to: 6, insert: "COMMIT" });
    // The window may still carry the statement delimiter in front.
    expect(casedKeywordBefore("; commit", "mysql", "upper")).toEqual({ from: 2, to: 8, insert: "COMMIT" });
    // OFFSET follows the LIMIT count; MODIFY follows the table name.
    expect(casedKeywordBefore("select 1 limit 1 offset", "mysql", "upper")).toEqual({ from: 17, to: 23, insert: "OFFSET" });
    expect(casedKeywordBefore("alter table t modify", "mysql", "upper")).toEqual({ from: 14, to: 20, insert: "MODIFY" });
  });

  it("classifies with the just-typed character as context", () => {
    const text = "create table t (status set";
    const from = text.lastIndexOf("set");
    // Without the `(` the lexer reads the SET clause keyword…
    expect(casedKeywordBefore(text, "mysql", "upper")).toEqual({ from, to: from + 3, insert: "SET" });
    // …and with it, MySQL's post-processing knows this is the SET data type.
    expect(casedKeywordBefore(text, "mysql", "upper", "(")).toBeNull();
    // A SET statement still converts.
    expect(casedKeywordBefore("set", "mysql", "upper", " ")).toEqual({ from: 0, to: 3, insert: "SET" });
  });

  it("classifies with the text already to the right of the word", () => {
    // Inserting a space inside an existing `set(...)`: the `(` after the caret
    // still makes this MySQL's SET data type, which the formatter leaves alone.
    expect(casedKeywordBefore("create table t (status set", "mysql", "upper", " ('a', 'b'))")).toBeNull();
  });
});
