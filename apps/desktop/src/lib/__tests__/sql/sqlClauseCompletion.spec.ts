import { snippet } from "@codemirror/autocomplete";
import { EditorState, type Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { buildSqlCompletionItemsFromContext, prepareSqlCompletionReplacement, sqlWhitespaceCompletionContext, type SqlCompletionProviderInput } from "@/lib/sql/sqlCompletion";
import { SqlCompletionAnalysisEngine } from "@/lib/sql/sqlCompletionAnalysis";

const join = "SELECT * FROM student s\nleft join major ";
const select = join + "m on s.major_id = m.id;\n\nselect * from student s where s.GRADE=2024;\n\n";
const options = { databaseType: "oracle", syntaxDialect: "oracle", semanticCompletionEnabled: true } as const;
const schema = "SCHOOL";
function columns(table: string, ...names: string[]) {
  return names.map((name) => ({ table, schema, name, dataType: "NUMBER(19)" }));
}
function complete(sql: string, overrides: Partial<SqlCompletionProviderInput> = {}, cursor = sql.length) {
  const { completionContext: context, positionalEligible } = new SqlCompletionAnalysisEngine().analyze({ sql, cursor, ...options });
  const items = buildSqlCompletionItemsFromContext(context, {
    databaseType: "oracle",
    currentSchema: schema,
    autoAliasTables: true,
    tables: ["STUDENT", "MAJOR"].map((name) => ({ name, schema, type: "table" })),
    columnsByTable: new Map([
      ["SCHOOL.STUDENT", columns("STUDENT", "ID", "SECOND_TEACHER_ID", "PERSON_ID", "EDUCATION_ID", "MAJOR_ID", "GRADE")],
      ["SCHOOL.MAJOR", columns("MAJOR", "ID")],
    ]),
    ...overrides,
  });
  const replacement = prepareSqlCompletionReplacement(sql, cursor, context, items);
  const accept = () => {
    const view = {
      state: EditorState.create({ doc: sql, selection: { anchor: cursor } }),
      dispatch(tr: Transaction) {
        this.state = tr.state;
      },
    };
    const first = replacement.items[0]!;
    expect(first.type).toBe("snippet");
    snippet(first.apply!)(view as unknown as EditorView, first, replacement.from, cursor);
    return view.state;
  };
  return { context, items, accept, auto: positionalEligible && (!/\s$/.test(sql.slice(0, cursor)) || !!sqlWhitespaceCompletionContext(sql, cursor, options)) };
}

describe("JOIN clause completion", () => {
  it.each(["", "m ", "m on", "m ON "])("completes the whole condition at %j without dropping or duplicating ON", (suffix) => {
    const result = complete(join + suffix);
    expect(result.auto).toBe(true);
    const state = result.accept();
    expect(state.doc.toString()).toBe(join + "m ON s.MAJOR_ID = m.ID");
    expect(state.selection.main.head).toBe(state.doc.length);
    expect(result.items.some((item) => item.label.includes("PERSON_ID ="))).toBe(false);
    if (suffix === "m on") expect(result.items.map((i) => i.type)).toEqual(["snippet", "keyword"]);
    if (suffix === "m ON ") expect(result.items.some((i) => i.type === "column")).toBe(true);
  });
  it("respects auto-alias preferences, keyword case and existing aliases", () => {
    expect(complete(join, { autoAliasTables: false }).accept().doc.toString()).toBe(join + "ON s.MAJOR_ID = major.ID");
    expect(complete(join, { preferredTableAlias: "s", keywordCase: "lower" }).accept().doc.toString()).toBe(join + "s2 on s.MAJOR_ID = s2.ID");
    expect(
      complete(join + "dept ")
        .accept()
        .doc.toString(),
    ).toBe(join + "dept ON s.MAJOR_ID = dept.ID");
  });
  it("prefers actual foreign keys over naming conventions", () => {
    const foreignKeysByTable = new Map([["SCHOOL.STUDENT", [{ name: "FK", column: "DEPARTMENT", ref_table: "MAJOR", ref_column: "CODE" }]]]);
    expect(
      complete(join + "m on", { foreignKeysByTable })
        .accept()
        .doc.toString(),
    ).toBe(join + "m ON s.DEPARTMENT = m.CODE");
  });
  it("suggests a shared key without inventing a second constraint on the same column", () => {
    const columnsByTable = new Map([
      ["SCHOOL.STUDENT", columns("STUDENT", "MAJOR_ID")],
      ["SCHOOL.MAJOR", columns("MAJOR", "MAJOR_ID", "ID")],
    ]);
    const { items } = complete(join, { columnsByTable });
    expect(items.some((i) => i.apply === "m ON s.MAJOR_ID = m.MAJOR_ID")).toBe(true);
    expect(items.some((i) => i.apply?.includes(" AND "))).toBe(false);
  });
  it.each(["cross join major ", "natural left outer join major ", "join major using ", "join major m on s.id = m.id ", "join major m on s.", "join major m -- on "])("leaves %j alone", (tail) => {
    expect(complete("select * from student s " + tail).context.joinContinuation).toBeUndefined();
  });
  it("does not trigger inside a whitespace gap before an existing condition", () => {
    const sql = join + "m  on s.major_id=m.id";
    const result = complete(sql, {}, join.length + 2);
    expect(result.auto).toBe(false);
    expect(result.context.joinContinuation).toBeUndefined();
  });
  it("ranks compatible same-name columns ahead of single columns after ON space (#18607)", () => {
    const sql = "SELECT TOP 100 *\nFROM pf_phlrhz a\nJOIN v_pf_phlrmx b ON ";
    const opts = { databaseType: "sqlserver", syntaxDialect: "sqlserver", semanticCompletionEnabled: true } as const;
    const { completionContext: context } = new SqlCompletionAnalysisEngine().analyze({ sql, cursor: sql.length, ...opts });
    const items = buildSqlCompletionItemsFromContext(context, {
      databaseType: "sqlserver",
      dialect: "sqlserver",
      currentSchema: "dbo",
      autoAliasTables: false,
      qualifyColumnCompletions: true,
      tables: [
        { name: "pf_phlrhz", schema: "dbo", type: "table" },
        { name: "v_pf_phlrmx", schema: "dbo", type: "view" },
      ],
      columnsByTable: new Map([
        [
          "dbo.pf_phlrhz",
          [
            { name: "Address", table: "pf_phlrhz", schema: "dbo", dataType: "varchar(500)" },
            { name: "BillNo", table: "pf_phlrhz", schema: "dbo", dataType: "varchar(50)" },
            { name: "HzID", table: "pf_phlrhz", schema: "dbo", dataType: "int", isPrimaryKey: true },
            { name: "MismatchCol", table: "pf_phlrhz", schema: "dbo", dataType: "varchar(50)" },
            { name: "id", table: "pf_phlrhz", schema: "dbo", dataType: "int", isPrimaryKey: true },
            { name: "owner_id", table: "pf_phlrhz", schema: "dbo", dataType: "int" },
          ],
        ],
        [
          "dbo.v_pf_phlrmx",
          [
            { name: "BillNo", table: "v_pf_phlrmx", schema: "dbo", dataType: "varchar(50)" },
            { name: "HzID", table: "v_pf_phlrmx", schema: "dbo", dataType: "int" },
            { name: "MismatchCol", table: "v_pf_phlrmx", schema: "dbo", dataType: "int" },
            { name: "Qty", table: "v_pf_phlrmx", schema: "dbo", dataType: "decimal(18,2)" },
          ],
        ],
      ]),
    });

    const billNoPairIndex = items.findIndex((item) => item.label === "a.BillNo = b.BillNo");
    const idColumnIndex = items.findIndex((item) => item.type === "column" && item.label === "a.id");
    const ownerIdColumnIndex = items.findIndex((item) => item.type === "column" && item.label === "a.owner_id");
    const addressColumnIndex = items.findIndex((item) => item.type === "column" && item.label === "a.Address");
    const firstColumnIndex = items.findIndex((item) => item.type === "column");
    expect(billNoPairIndex).toBeGreaterThanOrEqual(0);
    expect(idColumnIndex).toBeGreaterThan(billNoPairIndex);
    expect(ownerIdColumnIndex).toBeGreaterThan(billNoPairIndex);
    expect(ownerIdColumnIndex).toBeLessThan(addressColumnIndex);
    expect(firstColumnIndex).toBeGreaterThan(billNoPairIndex);
    expect(items.some((item) => item.label === "a.MismatchCol = b.MismatchCol")).toBe(false);
  });
  it("keeps non-key shared columns behind foreign keys and out of pre-ON suggestions (#18607)", () => {
    const columnsByTable = new Map([
      [
        "dbo.pf_phlrhz",
        [
          { name: "Address", table: "pf_phlrhz", schema: "dbo", dataType: "varchar(500)" },
          { name: "BillNo", table: "pf_phlrhz", schema: "dbo", dataType: "varchar(50)" },
          { name: "HzID", table: "pf_phlrhz", schema: "dbo", dataType: "int", isPrimaryKey: true },
        ],
      ],
      [
        "dbo.v_pf_phlrmx",
        [
          { name: "BillNo", table: "v_pf_phlrmx", schema: "dbo", dataType: "varchar(50)" },
          { name: "HzID", table: "v_pf_phlrmx", schema: "dbo", dataType: "int" },
        ],
      ],
    ]);
    const foreignKeysByTable = new Map([
      ["dbo.v_pf_phlrmx", [{ column: "HzID", ref_table: "pf_phlrhz", ref_column: "HzID", ref_schema: "dbo", constraint_name: "fk_hz" }]],
    ]);
    const opts = { databaseType: "sqlserver", syntaxDialect: "sqlserver", semanticCompletionEnabled: true } as const;
    const providerBase = {
      databaseType: "sqlserver" as const,
      dialect: "sqlserver" as const,
      currentSchema: "dbo",
      autoAliasTables: false,
      qualifyColumnCompletions: true,
      tables: [
        { name: "pf_phlrhz", schema: "dbo", type: "table" },
        { name: "v_pf_phlrmx", schema: "dbo", type: "view" },
      ],
      columnsByTable,
      foreignKeysByTable,
    };

    const afterOnSql = "SELECT TOP 100 *\nFROM pf_phlrhz a\nJOIN v_pf_phlrmx b ON ";
    const afterOnCtx = new SqlCompletionAnalysisEngine().analyze({ sql: afterOnSql, cursor: afterOnSql.length, ...opts }).completionContext;
    const afterOnItems = buildSqlCompletionItemsFromContext(afterOnCtx, providerBase);
    const fkIndex = afterOnItems.findIndex((item) => item.label === "b.HzID = a.HzID");
    const sharedIndex = afterOnItems.findIndex((item) => item.label === "a.BillNo = b.BillNo");
    const firstColumnIndex = afterOnItems.findIndex((item) => item.type === "column");
    expect(fkIndex).toBe(0);
    expect(sharedIndex).toBeGreaterThan(fkIndex);
    expect(firstColumnIndex).toBeGreaterThan(sharedIndex);
    expect(afterOnItems.some((item) => item.label === "a.HzID = b.HzID")).toBe(false);

    const beforeOnSql = "SELECT TOP 100 *\nFROM pf_phlrhz a\nJOIN v_pf_phlrmx b ON";
    const beforeOnCtx = new SqlCompletionAnalysisEngine().analyze({ sql: beforeOnSql, cursor: beforeOnSql.length, ...opts }).completionContext;
    const beforeOnItems = buildSqlCompletionItemsFromContext(beforeOnCtx, providerBase);
    expect(beforeOnItems.some((item) => item.label.includes("BillNo"))).toBe(false);
    expect(beforeOnItems.some((item) => item.label.includes("b.HzID = a.HzID"))).toBe(true);
  });
});

describe("UPDATE with the previous SELECT filter", () => {
  it.each(["", "SET "])("offers an editable assignment after the target and %j", (suffix) => {
    const result = complete(select + "update student s " + suffix);
    expect(result.auto).toBe(true);
    const state = result.accept();
    expect(state.doc.toString()).toBe(select + "update student s SET GRADE =  WHERE s.GRADE = 2024");
    expect(state.update(state.replaceSelection("2023")).state.doc.toString()).toBe(select + "update student s SET GRADE = 2023 WHERE s.GRADE = 2024");
    if (suffix) expect(result.items.some((i) => i.type === "column")).toBe(true);
  });
  it("remaps only field qualifiers and preserves literals and all conjuncts", () => {
    const query = "select * from a.student s where s.grade=2024 and s.name='s.Bob''s';\nupdate a.student t set ";
    expect(complete(query).accept().doc.toString()).toBe(query + "grade =  WHERE t.grade = 2024 AND t.name = 's.Bob''s'");
    expect(complete(select + "update student ").items[0]?.label).toBe("SET GRADE = … WHERE GRADE = 2024");
  });
  it.each([
    "major s where s.grade=2024",
    "a.student s where s.grade=2024",
    "student s join major m on s.major_id=m.id where s.grade=2024",
    "student s where x.grade=2024",
    "student s where s.grade=2024 or s.id=1",
    "student s where s.grade=2024 and",
    "student s where s.grade=2024 order by id",
    "student s where s.grade=2024 fetch first 1 rows only",
    "student s where s.grade in (select grade from major)",
    "student s where s.name='${1}'",
    "student s where s.grade=2024; delete from student",
    "student s",
  ])("does not copy an unsafe or unrelated predicate from %j", (tail) => {
    const sql = "select * from " + tail + ";\nupdate student s ";
    expect(complete(sql).context.updateContinuation).toBeUndefined();
    expect(sqlWhitespaceCompletionContext(sql, sql.length, options)).toBeNull();
  });
  it("respects keyword case without rewriting SQL literals", () => {
    const sql = "select * from student where grade = 2024 and name = 'Bob AND Alice'; update student s ";
    expect(complete(sql, { keywordCase: "lower" }).items[0]?.label).toBe("set grade = … where s.grade = 2024 and s.name = 'Bob AND Alice'");
  });
  it("never overwrites an existing WHERE", () => {
    const sql = select + "UPDATE student s SET  WHERE s.id=5";
    expect(complete(sql, {}, sql.indexOf("  WHERE") + 1).context.updateContinuation).toBeUndefined();
  });
});

describe("multi-table completion (#17168)", () => {
  it.each(["JOIN ", "LEFT JOIN ", "STRAIGHT_JOIN ", ",", ", "])("offers tables after %j with semantic completion enabled", (suffix) => {
    const sql = "SELECT * FROM customers" + (suffix.startsWith(",") ? "" : " ") + suffix;
    const result = new SqlCompletionAnalysisEngine().analyze({ sql, cursor: sql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true });
    expect(result.positionalEligible).toBe(true);
    if (sql.endsWith(" ")) expect(result.whitespaceContext).toBe("from");
    expect(result.completionContext.suggestTables).toBe(true);
  });
  it.each(["SELECT * FROM t JOIN |orders", "SELECT * FROM t, |orders", "SELECT * FROM t WHERE a IN (1, |", "SELECT * FROM t ORDER BY a, |", "SELECT * FROM t JOIN x ON f(x.a, |"])("does not start a table list at %j", (source) => {
    expect(sqlWhitespaceCompletionContext(source.replace("|", ""), source.indexOf("|"), { databaseType: "mysql" })).toBeNull();
  });
});
