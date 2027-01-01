import { describe, expect, it } from "vitest";
import { tableReferenceKey, buildSqlSemanticDiagnostics, offsetToLineColumn, sqlTextPositionToOffset, sqlTextSpanToOffsetRange } from "@/lib/sql/semantic/diagnostics";
import type { SqlReferenceAnalysis, SqlTextSpan } from "@/types/database";

const span = (startColumn: number, endColumn: number): SqlTextSpan => ({
  start_line: 1,
  start_column: startColumn,
  end_line: 1,
  end_column: endColumn,
});

describe("sqlTextSpanToOffsetRange inclusive column semantics", () => {
  it("preserves CRLF offsets before a diagnostic token", () => {
    const sql = "-- comment\r\nSELECT * FRO rules\r\nWHERE missing = 1";
    const range = sqlTextSpanToOffsetRange(sql, { start_line: 3, start_column: 7, end_line: 3, end_column: 13 });
    expect(range).toEqual({ from: sql.indexOf("missing"), to: sql.indexOf("missing") + "missing".length });
  });

  it("converts 1-based inclusive single-character and multi-character spans to exact 0-based slice ranges", () => {
    const sql = "SELECT id, name AS user_name FROM users;";

    // Single character 'i' in "id" at line 1, column 8
    const singleChar = sqlTextSpanToOffsetRange(sql, { start_line: 1, start_column: 8, end_line: 1, end_column: 8 });
    expect(singleChar).toEqual({ from: 7, to: 8 });
    expect(sql.slice(singleChar!.from, singleChar!.to)).toBe("i");

    // Two-character "id" from column 8 to 9 (inclusive)
    const idRange = sqlTextSpanToOffsetRange(sql, { start_line: 1, start_column: 8, end_line: 1, end_column: 9 });
    expect(idRange).toEqual({ from: 7, to: 9 });
    expect(sql.slice(idRange!.from, idRange!.to)).toBe("id");

    // Nine-character "user_name"
    const aliasStart = sql.indexOf("user_name");
    const aliasSpan: SqlTextSpan = {
      start_line: 1,
      start_column: aliasStart + 1,
      end_line: 1,
      end_column: aliasStart + "user_name".length,
    };
    const aliasRange = sqlTextSpanToOffsetRange(sql, aliasSpan);
    expect(aliasRange).toEqual({ from: aliasStart, to: aliasStart + "user_name".length });
    expect(sql.slice(aliasRange!.from, aliasRange!.to)).toBe("user_name");
  });

  it("does not overshoot into trailing delimiters such as commas or semicolons", () => {
    const sql = "SELECT USER_ID, col FROM users GROUP BY USER_ID;";
    const userIdCol = sql.indexOf("USER_ID");
    // "USER_ID" is 7 characters; 1-based columns are 8..=14
    const spanBeforeComma: SqlTextSpan = {
      start_line: 1,
      start_column: userIdCol + 1,
      end_line: 1,
      end_column: userIdCol + "USER_ID".length,
    };
    const rangeBeforeComma = sqlTextSpanToOffsetRange(sql, spanBeforeComma);
    expect(rangeBeforeComma).toEqual({ from: userIdCol, to: userIdCol + 7 });
    expect(sql.slice(rangeBeforeComma!.from, rangeBeforeComma!.to)).toBe("USER_ID");
    expect(sql[rangeBeforeComma!.to]).toBe(",");

    const lastCol = sql.lastIndexOf("USER_ID");
    const spanBeforeSemi: SqlTextSpan = {
      start_line: 1,
      start_column: lastCol + 1,
      end_line: 1,
      end_column: lastCol + "USER_ID".length,
    };
    const rangeBeforeSemi = sqlTextSpanToOffsetRange(sql, spanBeforeSemi);
    expect(rangeBeforeSemi).toEqual({ from: lastCol, to: lastCol + 7 });
    expect(sql.slice(rangeBeforeSemi!.from, rangeBeforeSemi!.to)).toBe("USER_ID");
    expect(sql[rangeBeforeSemi!.to]).toBe(";");
  });

  it("handles multi-line spans without overshooting the end line column", () => {
    const sql = "SELECT\n  user_name\nFROM users;";
    const multiLineSpan: SqlTextSpan = {
      start_line: 2,
      start_column: 3,
      end_line: 2,
      end_column: 11,
    };
    const range = sqlTextSpanToOffsetRange(sql, multiLineSpan);
    expect(range).not.toBeNull();
    expect(sql.slice(range!.from, range!.to)).toBe("user_name");
  });

  it("returns null for invalid or empty spans", () => {
    const sql = "SELECT 1;";
    expect(sqlTextSpanToOffsetRange(sql, { start_line: 0, start_column: 0, end_line: 0, end_column: 0 })).toBeNull();
    expect(sqlTextSpanToOffsetRange(sql, { start_line: 1, start_column: 10, end_line: 1, end_column: 5 })).toBeNull();
    expect(sqlTextSpanToOffsetRange(sql, { start_line: 5, start_column: 1, end_line: 5, end_column: 2 })).toBeNull();
  });
});

describe("buildSqlSemanticDiagnostics GROUP BY violations", () => {
  it("maps analyzer GROUP BY violations to error diagnostics", () => {
    const sql = "SELECT USER_ID, SUM(MONEY) FROM users GROUP BY USER_NAME";
    const analysis: SqlReferenceAnalysis = {
      tables: [],
      columns: [],
      group_by_violations: [{ span: span(8, 14), column: "USER_ID", qualifier: null }],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { tables: [], columnsByTable: new Map(), sql });

    expect(diagnostics).toEqual([
      {
        span: span(8, 14),
        message: "Column USER_ID must appear in the GROUP BY clause or be used in an aggregate function",
        severity: "error",
      },
    ]);
  });

  it("downgrades the severity to warning on PostgreSQL", () => {
    const analysis: SqlReferenceAnalysis = {
      tables: [],
      columns: [],
      group_by_violations: [{ span: span(8, 11), column: "name", qualifier: "u" }],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { tables: [], columnsByTable: new Map(), databaseType: "postgres" });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.severity).toBe("warning");
  });

  it("includes the qualifier in the message and tolerates missing sql", () => {
    const analysis: SqlReferenceAnalysis = {
      tables: [],
      columns: [],
      group_by_violations: [{ span: span(1, 4), column: "name", qualifier: "u" }],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { tables: [], columnsByTable: new Map() });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toBe("Column u.name must appear in the GROUP BY clause or be used in an aggregate function");
    expect(diagnostics[0]?.severity).toBe("error");
  });
});

describe("buildSqlSemanticDiagnostics Oracle pseudo-columns", () => {
  const buildAnalysis = (sql: string, token: string, options: { quoted?: boolean; qualifier?: string } = {}) => {
    const tokenStart = sql.indexOf(token);
    const start = options.quoted ? tokenStart - 1 : tokenStart;
    const end = options.quoted ? tokenStart + token.length + 1 : tokenStart + token.length;
    return {
      tables: [{ name: "users", span: span(sql.indexOf("users") + 1, sql.indexOf("users") + "users".length) }],
      columns: [{ name: token, qualifier: options.qualifier ?? null, span: span(start + 1, end) }],
    };
  };

  it("accepts unqualified Oracle pseudo-columns missing from table metadata", () => {
    const sql = "SELECT * FROM users WHERE ROWNUM < 10;";
    const analysis = buildAnalysis(sql, "ROWNUM");

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "oracle",
    });

    expect(diagnostics).toEqual([]);
  });

  it("keeps validating quoted pseudo-column names as real columns", () => {
    const sql = 'SELECT * FROM users WHERE "ROWNUM" < 10;';
    const analysis = buildAnalysis(sql, "ROWNUM", { quoted: true });

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "oracle",
    });

    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual(["Unknown column ROWNUM"]);
  });
});

describe("buildSqlSemanticDiagnostics projection aliases in GROUP BY / ORDER BY (#11627)", () => {
  it("accepts SELECT projection aliases in GROUP BY even when terminated with a semicolon", () => {
    const sql = "SELECT CASE WHEN submitter_id IS NOT NULL THEN 'A' ELSE 'B' END AS repair_type, COUNT(*) AS row_cnt FROM ipu_quotation GROUP BY repair_type;";
    const aliasStart = sql.indexOf("GROUP BY repair_type") + "GROUP BY ".length;
    const aliasEnd = aliasStart + "repair_type".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "ipu_quotation", span: span(sql.indexOf("ipu_quotation") + 1, sql.indexOf("ipu_quotation") + "ipu_quotation".length) }],
      columns: [
        { name: "submitter_id", qualifier: null, span: span(sql.indexOf("submitter_id") + 1, sql.indexOf("submitter_id") + "submitter_id".length) },
        { name: "repair_type", qualifier: null, span: span(aliasStart + 1, aliasEnd) },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "ipu_quotation" }],
      columnsByTable: new Map([["ipu_quotation", [{ name: "submitter_id" }]]]),
      loadedColumnTables: new Set(["ipu_quotation"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics).toEqual([]);
  });

  it("accepts projection aliases in ORDER BY terminated with a semicolon", () => {
    const sql = "SELECT id, name AS user_name FROM users ORDER BY user_name;";
    const aliasStart = sql.indexOf("ORDER BY user_name") + "ORDER BY ".length;
    const aliasEnd = aliasStart + "user_name".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "users", span: span(sql.indexOf("users") + 1, sql.indexOf("users") + "users".length) }],
      columns: [
        { name: "id", qualifier: null, span: span(sql.indexOf("id") + 1, sql.indexOf("id") + 2) },
        { name: "name", qualifier: null, span: span(sql.indexOf("name") + 1, sql.indexOf("name") + 4) },
        { name: "user_name", qualifier: null, span: span(aliasStart + 1, aliasEnd) },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }, { name: "name" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics).toEqual([]);
  });

  it("still reports genuinely unknown columns in GROUP BY", () => {
    const sql = "SELECT id, name AS user_name FROM users GROUP BY missing_col;";
    const colStart = sql.indexOf("missing_col");
    const colEnd = colStart + "missing_col".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "users", span: span(sql.indexOf("users") + 1, sql.indexOf("users") + "users".length) }],
      columns: [
        { name: "id", qualifier: null, span: span(sql.indexOf("id") + 1, sql.indexOf("id") + 2) },
        { name: "name", qualifier: null, span: span(sql.indexOf("name") + 1, sql.indexOf("name") + 4) },
        { name: "missing_col", qualifier: null, span: span(colStart + 1, colEnd) },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }, { name: "name" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics.map((d) => d.message)).toEqual(["Unknown column missing_col"]);
  });

  it("accepts projection aliases in GROUP BY when another expression contains a string literal with a semicolon", () => {
    const sql = "SELECT CASE WHEN status = ';' THEN 'semi;' ELSE 'other' END AS status_alias, COUNT(*) AS total FROM orders GROUP BY CONCAT(category, ';'), status_alias;";
    const aliasStart = sql.indexOf(", status_alias;") + ", ".length;
    const aliasEnd = aliasStart + "status_alias".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "orders", span: span(sql.indexOf("orders") + 1, sql.indexOf("orders") + "orders".length) }],
      columns: [
        { name: "status", qualifier: null, span: span(sql.indexOf("status") + 1, sql.indexOf("status") + "status".length) },
        { name: "category", qualifier: null, span: span(sql.indexOf("category") + 1, sql.indexOf("category") + "category".length) },
        { name: "status_alias", qualifier: null, span: span(aliasStart + 1, aliasEnd) },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "orders" }],
      columnsByTable: new Map([["orders", [{ name: "status" }, { name: "category" }]]]),
      loadedColumnTables: new Set(["orders"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics).toEqual([]);
  });

  it("accepts projection aliases in GROUP BY in the second statement of a multi-statement script", () => {
    const sql = "SELECT 1;\nSELECT id, name AS user_name FROM users GROUP BY user_name;";
    const secondLine = "SELECT id, name AS user_name FROM users GROUP BY user_name;";
    const aliasStartOnLine = secondLine.indexOf("GROUP BY user_name") + "GROUP BY ".length;
    const aliasEndOnLine = aliasStartOnLine + "user_name".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "users", span: { start_line: 2, start_column: secondLine.indexOf("users") + 1, end_line: 2, end_column: secondLine.indexOf("users") + "users".length } }],
      columns: [
        { name: "id", qualifier: null, span: { start_line: 2, start_column: secondLine.indexOf("id") + 1, end_line: 2, end_column: secondLine.indexOf("id") + 2 } },
        { name: "name", qualifier: null, span: { start_line: 2, start_column: secondLine.indexOf("name") + 1, end_line: 2, end_column: secondLine.indexOf("name") + 4 } },
        { name: "user_name", qualifier: null, span: { start_line: 2, start_column: aliasStartOnLine + 1, end_line: 2, end_column: aliasEndOnLine } },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }, { name: "name" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics).toEqual([]);
  });

  it("accepts projection aliases in GROUP BY in the first statement followed by another statement", () => {
    const sql = "SELECT id, name AS user_name FROM users GROUP BY user_name;\nSELECT 2;";
    const aliasStart = sql.indexOf("GROUP BY user_name") + "GROUP BY ".length;
    const aliasEnd = aliasStart + "user_name".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "users", span: span(sql.indexOf("users") + 1, sql.indexOf("users") + "users".length) }],
      columns: [
        { name: "id", qualifier: null, span: span(sql.indexOf("id") + 1, sql.indexOf("id") + 2) },
        { name: "name", qualifier: null, span: span(sql.indexOf("name") + 1, sql.indexOf("name") + 4) },
        { name: "user_name", qualifier: null, span: span(aliasStart + 1, aliasEnd) },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }, { name: "name" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics).toEqual([]);
  });

  it("still reports genuinely unknown columns in multi-statement scripts", () => {
    const sql = "SELECT 1;\nSELECT id, name AS user_name FROM users GROUP BY missing_col;";
    const secondLine = "SELECT id, name AS user_name FROM users GROUP BY missing_col;";
    const colStartOnLine = secondLine.indexOf("missing_col");
    const colEndOnLine = colStartOnLine + "missing_col".length;

    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "users", span: { start_line: 2, start_column: secondLine.indexOf("users") + 1, end_line: 2, end_column: secondLine.indexOf("users") + "users".length } }],
      columns: [
        { name: "id", qualifier: null, span: { start_line: 2, start_column: secondLine.indexOf("id") + 1, end_line: 2, end_column: secondLine.indexOf("id") + 2 } },
        { name: "name", qualifier: null, span: { start_line: 2, start_column: secondLine.indexOf("name") + 1, end_line: 2, end_column: secondLine.indexOf("name") + 4 } },
        { name: "missing_col", qualifier: null, span: { start_line: 2, start_column: colStartOnLine + 1, end_line: 2, end_column: colEndOnLine } },
      ],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "users" }],
      columnsByTable: new Map([["users", [{ name: "id" }, { name: "name" }]]]),
      loadedColumnTables: new Set(["users"]),
      sql,
      databaseType: "mysql",
    });

    expect(diagnostics.map((d) => d.message)).toEqual(["Unknown column missing_col"]);
  });
});

describe("sqlTextPositionToOffset / offsetToLineColumn code-point columns", () => {
  // The Rust analyzer (sqlparser) counts columns in Unicode code points (one
  // per char), while JS offsets are UTF-16 code units: a non-BMP character
  // such as U+1F600 advances the column by 1 but occupies two units. The two
  // helpers must stay exact inverses so spans round-trip on such lines.

  it("converts code-point columns past a non-BMP character to exact UTF-16 offsets", () => {
    const sql = "SELECT '😀', employer->region FROM employees";
    // The emoji contributes two UTF-16 units, so "region" sits at UTF-16
    // offset 23 although only 22 code points precede it.
    expect(sql.indexOf("region")).toBe(23);
    const offset = sqlTextPositionToOffset(sql, 1, 22);
    expect(offset).toBe(23);
    expect(sql.slice(offset!, offset! + "region".length)).toBe("region");
    expect(offsetToLineColumn(sql, offset!)).toEqual({ line: 1, column: 22 });
  });

  it("round-trips every code-point column on a line containing non-BMP characters", () => {
    const sql = "SELECT '😀', employer->region FROM employees";
    const codePointCount = Array.from(sql).length;
    expect(codePointCount).toBe(sql.length - 1);
    for (let column = 0; column <= codePointCount; column += 1) {
      const offset = sqlTextPositionToOffset(sql, 1, column);
      expect(offsetToLineColumn(sql, offset!)).toEqual({ line: 1, column });
    }
    expect(sqlTextPositionToOffset(sql, 1, codePointCount)).toBe(sql.length);
  });

  it("round-trips multi-line text with a non-BMP character on a later line", () => {
    const sql = "SELECT id,\n  '😀' AS emoji, employer->region FROM employees";
    const lineStart = sql.indexOf("\n") + 1;
    const regionColumn = Array.from(sql.slice(lineStart, sql.indexOf("region"))).length;
    const offset = sqlTextPositionToOffset(sql, 2, regionColumn);
    expect(sql.slice(offset!, offset! + "region".length)).toBe("region");
    expect(offsetToLineColumn(sql, offset!)).toEqual({ line: 2, column: regionColumn });
    expect(offsetToLineColumn(sql, sql.indexOf("employer"))).toEqual({ line: 2, column: Array.from(sql.slice(lineStart, sql.indexOf("employer"))).length });
  });

  it("keeps BMP-only lines on the previous 1:1 UTF-16 behavior", () => {
    const sql = "SELECT employer, employer->region FROM employees";
    for (let column = 0; column <= sql.length; column += 1) {
      expect(sqlTextPositionToOffset(sql, 1, column)).toBe(Math.min(column, sql.length));
      expect(offsetToLineColumn(sql, column)).toEqual({ line: 1, column: Math.min(column, sql.length) });
    }
  });
});

describe("buildSqlSemanticDiagnostics Caché/IRIS arrow property references (#15566)", () => {
  // No TS harness runs the Rust analyzer here, so the spans below carry the
  // exact 1-based columns the Rust sqlparser analyzer would emit: columns are
  // Unicode code points, and each `->` right-hand side is recorded as a plain
  // column reference because sqlReferenceAnalysisDialectFor routes "iris" to
  // the generic analyzer.
  const codePointSpan = (sql: string, from: number, to: number): SqlTextSpan => ({
    start_line: 1,
    start_column: Array.from(sql.slice(0, from)).length + 1,
    end_line: 1,
    end_column: Array.from(sql.slice(0, to)).length + 1,
  });
  const columnRef = (sql: string, name: string) => ({ name, qualifier: null, span: codePointSpan(sql, sql.indexOf(name), sql.indexOf(name) + name.length) });
  const irisSchema = (table: string, columns: string[]) => ({
    tables: [{ name: table }],
    columnsByTable: new Map([[table, columns.map((name) => ({ name }))]]),
    loadedColumnTables: new Set([table]),
    databaseType: "iris" as const,
  });

  it("ignores an arrow property that follows a non-BMP character", () => {
    // Regression for the code-point vs UTF-16 mismatch: the Rust analyzer
    // emits `region` at 1-based column 23; converting that column naively as
    // a UTF-16 index yields the offset of `>`, which is not in the arrow
    // offset set, so `region` stayed falsely flagged.
    const sql = "SELECT '😀', employer->region FROM employees";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "employer"), columnRef(sql, "region")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics).toEqual([]);
  });

  it("filters every right-hand side of a chained arrow traversal", () => {
    const sql = "SELECT ARCIM_PHCDF_DR->PHCDF_PHCF_DR->PHCF_Desc FROM arcim_phcdf_dr";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "arcim_phcdf_dr", span: codePointSpan(sql, sql.indexOf("arcim_phcdf_dr"), sql.indexOf("arcim_phcdf_dr") + "arcim_phcdf_dr".length) }],
      columns: [columnRef(sql, "PHCDF_PHCF_DR"), columnRef(sql, "PHCF_Desc")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("arcim_phcdf_dr", ["RowID"]), sql });

    expect(diagnostics).toEqual([]);
  });

  it("filters a quoted arrow target spanned over the quotes", () => {
    const sql = 'SELECT employer, employer->"region" FROM employees';
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "employer"), { name: "region", qualifier: null, span: codePointSpan(sql, sql.indexOf('"region"'), sql.indexOf('"region"') + '"region"'.length) }],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics).toEqual([]);
  });

  it("filters a quoted arrow target spanned inside the quotes", () => {
    // Whichever convention the Rust analyzer uses for quoted identifiers, both
    // the quote offset and the first inner offset are in the filter set.
    const sql = 'SELECT employer, employer->"region" FROM employees';
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "employer"), columnRef(sql, "region")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics).toEqual([]);
  });

  it("does not create filter offsets from arrow syntax inside string literals", () => {
    const sql = "SELECT 'a->region', missing_col FROM employees";
    // The analyzer would never record a string-internal identifier as a
    // column; recording one here proves no filter offset was created at that
    // position (a string-unaware scanner would suppress this diagnostic),
    // and the genuinely missing column after the literal is still reported.
    const regionInsideString = codePointSpan(sql, sql.indexOf("region"), sql.indexOf("region") + "region".length);
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [{ name: "region", qualifier: null, span: regionInsideString }, columnRef(sql, "missing_col")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual(["Unknown column region", "Unknown column missing_col"]);
  });

  it("does not create filter offsets from arrow syntax inside comments", () => {
    const sql = "SELECT missing_col FROM employees -- did you mean -> region";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "missing_col")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual(["Unknown column missing_col"]);
  });

  it("still reports a genuinely missing column on the left-hand side of an arrow", () => {
    const sql = "SELECT missing->region FROM employees";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "missing"), columnRef(sql, "region")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual(["Unknown column missing"]);
  });

  it("keeps reporting arrow right-hand sides for other dialects", () => {
    const sql = "SELECT employer, employer->region FROM employees";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "employer"), columnRef(sql, "region")],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, {
      tables: [{ name: "employees" }],
      columnsByTable: new Map([["employees", [{ name: "employer" }]]]),
      loadedColumnTables: new Set(["employees"]),
      sql,
      databaseType: "postgres",
    });

    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual(["Unknown column region"]);
  });

  it("does not report a GROUP BY violation for an arrow property under iris", () => {
    const sql = "SELECT employer, employer->region, COUNT(*) FROM employees GROUP BY employer";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "employer"), columnRef(sql, "region")],
      group_by_violations: [{ span: columnRef(sql, "region").span, column: "region", qualifier: null }],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer"]), sql });

    expect(diagnostics).toEqual([]);
  });

  it("still reports GROUP BY violations for columns that are not arrow properties", () => {
    const sql = "SELECT employer, employer->region, secret_col, COUNT(*) FROM employees GROUP BY employer";
    const analysis: SqlReferenceAnalysis = {
      tables: [{ name: "employees", span: codePointSpan(sql, sql.indexOf("employees"), sql.indexOf("employees") + "employees".length) }],
      columns: [columnRef(sql, "employer"), columnRef(sql, "region"), columnRef(sql, "secret_col")],
      group_by_violations: [{ span: columnRef(sql, "secret_col").span, column: "secret_col", qualifier: null }],
    };

    const diagnostics = buildSqlSemanticDiagnostics(analysis, { ...irisSchema("employees", ["employer", "secret_col"]), sql });

    expect(diagnostics).toEqual([
      {
        span: columnRef(sql, "secret_col").span,
        message: "Column secret_col must appear in the GROUP BY clause or be used in an aggregate function",
        severity: "error",
      },
    ]);
  });
});

describe("SQL Server unqualified join columns", () => {
  const analysis: SqlReferenceAnalysis = {
    scopes: [{ id: 0, direct_table_sources_only: true }],
    tables: [
      { name: "a", scope_id: 0, span: span(21, 21) },
      { name: "b", scope_id: 0, span: span(28, 28) },
    ],
    columns: [{ name: "missing", scope_id: 0, span: span(8, 14) }],
  };

  function diagnose(source: SqlReferenceAnalysis, secondColumn?: string) {
    const columnsByTable = new Map([["a", [{ name: "id", table: "a" }]]]);
    if (secondColumn) columnsByTable.set("b", [{ name: secondColumn, table: "b" }]);
    return buildSqlSemanticDiagnostics(source, { databaseType: "sqlserver", tables: [], columnsByTable }).map((item) => item.message);
  }

  it("requires complete metadata and checks every source", () => {
    expect(diagnose(analysis, "id")).toEqual(["Unknown column missing"]);
    expect(diagnose(analysis)).toEqual([]);
    expect(diagnose(analysis, "missing")).toEqual([]);
  });

  it("does not infer a missing column across derived tables or correlated scopes", () => {
    expect(diagnose({ ...analysis, scopes: [{ id: 0, direct_table_sources_only: false }] }, "id")).toEqual([]);
    expect(diagnose({ ...analysis, scopes: [{ id: 0, direct_table_sources_only: true, parent_id: 1 }] }, "id")).toEqual([]);
  });
});

it("PostgreSQL missing relations do not suppress diagnostics for another schema with the same folded name", () => {
  const mixed = { name: "users", schema: "Tenant", schemaQuoted: true, alias: "a", span: span(20, 33) };
  const lower = { name: "users", schema: "tenant", schemaQuoted: false, alias: "b", span: span(42, 53) };
  expect(tableReferenceKey({ ...mixed, schemaQuoted: false }, "postgres")).toBe(tableReferenceKey(lower, "postgres"));
  const diagnostics = buildSqlSemanticDiagnostics(
    { tables: [mixed, lower], columns: [{ name: "missing", qualifier: "a", span: span(8, 16) }] },
    {
      databaseType: "postgres",
      tables: [],
      columnsByTable: new Map([["Tenant.users:quoted:s=1:t=0", [{ name: "id", table: "users", schema: "Tenant" }]]]),
      missingTables: new Set([tableReferenceKey(lower, "postgres")]),
    },
  );
  expect(diagnostics.map((diagnostic) => diagnostic.message).sort()).toEqual(["Unknown column a.missing", "Unknown table tenant.users"]);
});
