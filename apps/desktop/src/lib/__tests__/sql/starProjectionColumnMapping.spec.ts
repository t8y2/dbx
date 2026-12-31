import { describe, expect, it } from "vitest";
import { allEditableColumnsWriteable, analyzeEditableQueryEditability, resolveSourceColumnsByOrdinal, sourceColumnsForResult, type EditableQueryInfo } from "@/lib/sql/sqlAnalysis";

/**
 * An unqualified `*` is unambiguous when the query has exactly one source,
 * so it must bind to that source the same way a qualified `alias.*` does.
 * Regression coverage for #8015: `SELECT *, col FROM t` (bare star mixed
 * with an explicit column, single source, no alias) was dropping the star
 * expansion entirely because the bare-star projection carried no
 * `sourceKey`, misaligning every result column from that point on.
 */
describe("single-source star projection column mapping", () => {
  it("keeps explicit aliases bound to the projection when result labels are available", () => {
    const result = analyzeEditableQueryEditability("SELECT amount AS id, id AS amount FROM orders");
    expect(result.editable).toBe(true);
    if (!result.editable) return;

    const source = { key: "orders:0", tableName: "orders" };
    const resolved = resolveSourceColumnsByOrdinal("mysql", result.analysis, [{ source, columns: [{ name: "id" }, { name: "amount" }] }], ["id", "amount"]);
    expect(resolved.map((ref) => ref?.sourceColumn)).toEqual(["amount", "id"]);
  });

  it("expands a bare unqualified star mixed with an explicit column", () => {
    const result = analyzeEditableQueryEditability("SELECT *, amount FROM orders");
    expect(result.editable).toBe(true);
    if (!result.editable) return;

    const source = { key: "orders:0", tableName: "orders" };
    const resolved = resolveSourceColumnsByOrdinal("mysql", result.analysis, [{ source, columns: [{ name: "id" }, { name: "user_id" }, { name: "amount" }] }], 4);
    expect(resolved).toEqual([
      { sourceKey: "orders:0", sourceColumn: "id" },
      { sourceKey: "orders:0", sourceColumn: "user_id" },
      { sourceKey: "orders:0", sourceColumn: "amount" },
      { sourceKey: "orders:0", sourceColumn: "amount" },
    ]);
  });

  it("expands a bare unqualified star mixed with an aliased source and leading explicit columns", () => {
    // Matches the issue's own repro shape: qualified explicit columns before
    // a trailing bare `*`, single aliased source, no primary key.
    const result = analyzeEditableQueryEditability("SELECT fl.sqlicenseno, fl.sqtypetext, * FROM flow_licenseapprove AS fl");
    expect(result.editable).toBe(true);
    if (!result.editable) return;

    const source = { key: "fl:0", tableName: "flow_licenseapprove" };
    const resolved = resolveSourceColumnsByOrdinal("kingbase", result.analysis, [{ source, columns: [{ name: "sqlicenseno" }, { name: "sqtypetext" }, { name: "uniformid" }, { name: "sqtypeid" }] }], 5);
    expect(resolved).toEqual([
      { sourceKey: "fl:0", sourceColumn: "sqlicenseno" },
      { sourceKey: "fl:0", sourceColumn: "sqtypetext" },
      { sourceKey: "fl:0", sourceColumn: "sqlicenseno" },
      { sourceKey: "fl:0", sourceColumn: "sqtypetext" },
      { sourceKey: "fl:0", sourceColumn: "uniformid" },
    ]);
  });

  it("still expands a plain unqualified star with no other columns (baseline, unchanged)", () => {
    const result = analyzeEditableQueryEditability("SELECT * FROM orders");
    expect(result.editable).toBe(true);
    if (!result.editable) return;
    expect(result.analysis.selectStar).toBe(true);

    const source = { key: "orders:0", tableName: "orders" };
    const resolved = resolveSourceColumnsByOrdinal("mysql", result.analysis, [{ source, columns: [{ name: "id" }, { name: "amount" }] }], 2);
    expect(resolved).toEqual([
      { sourceKey: "orders:0", sourceColumn: "id" },
      { sourceKey: "orders:0", sourceColumn: "amount" },
    ]);
  });

  it("keeps a case-folded explicit column before an Oracle star aligned by ordinal", () => {
    const analysis: EditableQueryInfo = {
      schema: "APP",
      tableName: "TABLE1",
      tableAlias: "t1",
      selectStar: false,
      columns: [
        { sourceName: "ID", sourceNameQuoted: false, sourceQualifier: "t1", sourceKey: "t1:0", resultName: "id", expression: "t1.id" },
        { sourceName: "ID", sourceNameQuoted: false, sourceQualifier: "t1", sourceKey: "t1:0", resultName: "ID", expression: "t1.ID" },
        { sourceName: "NAME", sourceNameQuoted: false, sourceQualifier: "t1", sourceKey: "t1:0", resultName: "NAME", expression: "t1.NAME" },
      ],
    };

    expect(sourceColumnsForResult(analysis, ["ID", "ID", "NAME"], "t1:0", "oracle", ["ID"])).toEqual(["ID", "ID", "NAME"]);
  });

  it.each(["oracle", "oceanbase-oracle", "dameng", "db2", "saphana"] as const)("matches lowercase unquoted projections before table_name.* on %s (#16690)", (databaseType) => {
    const analysis: EditableQueryInfo = {
      schema: "APP",
      tableName: "TABLE_NAME",
      selectStar: false,
      columns: [
        { sourceName: "COLUMN1", sourceNameQuoted: false, sourceKey: "table_name:0", resultName: "column1", expression: "column1" },
        { sourceName: "ID", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "ID", resultNameQuoted: true, expression: "table_name.ID" },
        { sourceName: "COLUMN1", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "COLUMN1", resultNameQuoted: true, expression: "table_name.COLUMN1" },
        { sourceName: "COLUMN2", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "COLUMN2", resultNameQuoted: true, expression: "table_name.COLUMN2" },
      ],
    };

    expect(allEditableColumnsWriteable(analysis, ["COLUMN1", "ID", "COLUMN1", "COLUMN2"], undefined, databaseType)).toBe(true);
    expect(sourceColumnsForResult(analysis, ["COLUMN1", "ID", "COLUMN1", "COLUMN2"], "table_name:0", databaseType, ["ID"])).toEqual(["COLUMN1", "ID", "COLUMN1", "COLUMN2"]);
  });

  it("tracks an unquoted alias with the same spelling as its quoted source", () => {
    const result = analyzeEditableQueryEditability('select "column1" as column1, t.* from t');
    expect(result.analysis?.columns[0]).toMatchObject({ sourceName: "column1", sourceNameQuoted: true, resultName: "column1", resultNameQuoted: false });
  });

  it("keeps quoted case-sensitive identifiers distinct from folded identifiers in Oracle (#16690)", () => {
    const quotedTableAnalysis: EditableQueryInfo = {
      schema: "APP",
      tableName: "TABLE_NAME",
      selectStar: false,
      columns: [
        { sourceName: "column1", sourceNameQuoted: true, sourceKey: "table_name:0", resultName: "column1", resultNameQuoted: true, expression: '"column1"' },
        { sourceName: "ID", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "ID", resultNameQuoted: true, expression: "table_name.ID" },
        { sourceName: "COLUMN1", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "COLUMN1", resultNameQuoted: true, expression: "table_name.COLUMN1" },
        { sourceName: "column1", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "column1", resultNameQuoted: true, expression: "table_name.column1" },
      ],
    };

    expect(allEditableColumnsWriteable(quotedTableAnalysis, ["column1", "ID", "COLUMN1", "column1"], undefined, "oracle")).toBe(true);
    expect(sourceColumnsForResult(quotedTableAnalysis, ["column1", "ID", "COLUMN1", "column1"], "table_name:0", "oracle", ["ID"])).toEqual(["column1", "ID", "COLUMN1", "column1"]);

    // A quoted lowercase projection must not silently match an uppercase result label.
    expect(allEditableColumnsWriteable(quotedTableAnalysis, ["COLUMN1", "ID", "COLUMN1", "column1"], undefined, "oracle")).toBe(false);
    expect(sourceColumnsForResult(quotedTableAnalysis, ["COLUMN1", "ID", "COLUMN1", "column1"], "table_name:0", "oracle", ["ID"])).toBeUndefined();
  });

  it("supports Dameng case-preserving columns and PostgreSQL lowercase folding before table_name.*", () => {
    const damengPreserved: EditableQueryInfo = {
      schema: "APP",
      tableName: "table_name",
      selectStar: false,
      columns: [
        { sourceName: "column1", sourceNameQuoted: false, sourceKey: "table_name:0", resultName: "column1", expression: "column1" },
        { sourceName: "id", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "id", resultNameQuoted: true, expression: "table_name.id" },
        { sourceName: "column1", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "column1", resultNameQuoted: true, expression: "table_name.column1" },
      ],
    };
    expect(allEditableColumnsWriteable(damengPreserved, ["column1", "id", "column1"], undefined, "dameng")).toBe(true);
    expect(sourceColumnsForResult(damengPreserved, ["column1", "id", "column1"], "table_name:0", "dameng", ["id"])).toEqual(["column1", "id", "column1"]);

    const postgresFolded: EditableQueryInfo = {
      schema: "public",
      tableName: "table_name",
      selectStar: false,
      columns: [
        { sourceName: "column1", sourceNameQuoted: false, sourceKey: "table_name:0", resultName: "COLUMN1", expression: "COLUMN1" },
        { sourceName: "id", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "id", resultNameQuoted: true, expression: "table_name.id" },
        { sourceName: "column1", sourceNameQuoted: true, sourceQualifier: "table_name", sourceKey: "table_name:0", resultName: "column1", resultNameQuoted: true, expression: "table_name.column1" },
      ],
    };
    expect(allEditableColumnsWriteable(postgresFolded, ["column1", "id", "column1"], undefined, "postgres")).toBe(true);
    expect(sourceColumnsForResult(postgresFolded, ["column1", "id", "column1"], "table_name:0", "postgres", ["id"])).toEqual(["column1", "id", "column1"]);
  });
});
