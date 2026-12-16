import { describe, expect, it } from "vitest";
import { findSqlTodoComments } from "../sqlTodoSearch";

describe("SQL TODO comments", () => {
  it("ignores strings, quoted identifiers, and substrings and locates comment markers in UTF-16 columns", () => {
    const sql = "SELECT 'TODO', `TODO`, $$-- TODO$$;\r\n/* TODO: first\r\n * todo: second TODO\r\n */ SELECT 1; -- 🙂 TODO: third\n-- TODO_LIST and todoing";
    const result = findSqlTodoComments(sql);
    expect(result.totalMatches).toBe(3);
    expect(result.matches.map(({ lineNumber, column, segments }) => [lineNumber, column, segments[0]?.text])).toEqual([
      [2, 4, "TODO"],
      [3, 4, "todo"],
      [4, 21, "TODO"],
    ]);
  });

  it.each(["mysql", "doris"])("requires whitespace after double dashes in %s", (dialect) => {
    const sql = "SELECT a--TODO\n-- TODO: dash comment\n# TODO: hash comment";
    const result = findSqlTodoComments(sql, 100, dialect);
    expect(result.matches.map(({ lineNumber }) => lineNumber)).toEqual([2, 3]);
  });

  it.each(["postgres", "sqlserver"])("allows bare double dashes and excludes hash lines in %s", (dialect) => {
    const sql = "SELECT a--TODO\n-- TODO: dash comment\n# TODO: hash comment";
    const result = findSqlTodoComments(sql, 100, dialect);
    expect(result.matches.map(({ lineNumber }) => lineNumber)).toEqual([1, 2]);
  });

  it("counts every matching line after reaching the preview limit", () => {
    expect(findSqlTodoComments("# TODO: a\n-- TODO: b\n/* TODO: c */", 1)).toMatchObject({ totalMatches: 3, matches: [{ lineNumber: 1, column: 3 }] });
  });

  it("rejects Unicode word characters on either side and excludes the separator from the marker", () => {
    const result = findSqlTodoComments("-- 待TODO TODO办 𐐀TODO TODO𐐀\n-- 待TODO,TODO: valid");
    expect(result).toMatchObject({
      totalMatches: 1,
      matches: [
        {
          lineNumber: 2,
          column: 10,
          lineText: "TODO: valid",
          segments: [
            { text: "TODO", matched: true },
            { text: ": valid", matched: false },
          ],
        },
      ],
    });
  });
});
