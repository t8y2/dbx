import { describe, expect, it } from "vitest";
import { normalizeOracleParameterRules, validOracleParameterRules } from "@/lib/sql/oracleParameterRules";
import { sqlParameterLiteral, substituteSqlParameters } from "@/lib/sql/sqlParameters";

const rule = { name: "Birth date", template: "TO_DATE({value}, 'YYYY-MM-DD HH24:MI:SS')" };
const options = { databaseType: "oracle" as const, oracleParameterRules: [rule] };

describe("Oracle temporal SQL parameters", () => {
  it("expands both ends of a named range and repeated parameters without changing quoted text", () => {
    const sql = "SELECT ':start' FROM baby WHERE birth_date >= :start AND birth_date <= :end AND created >= :start";
    expect(substituteSqlParameters(sql, { start: { kind: "timestamp", value: "2024-04-01 12:34:56.789" }, end: { kind: "date", value: "2024-05-01" } }, options)).toBe(
      "SELECT ':start' FROM baby WHERE birth_date >= TIMESTAMP '2024-04-01 12:34:56.789' AND birth_date <= DATE '2024-05-01' AND created >= TIMESTAMP '2024-04-01 12:34:56.789'",
    );
  });
  it("uses explicit input formats for OceanBase Oracle literals", () => {
    const ob = {
      databaseType: "oceanbase-oracle" as const,
      oracleParameterRules: [
        { name: "DOB", template: "DATE {value}" },
        { name: "Local", template: "timestamp {value}" },
      ],
    };
    for (const kind of ["date", "oracle:DOB"] as const) expect(sqlParameterLiteral({ kind, value: "2025-01-02" }, ob)).toBe("TO_DATE('2025-01-02', 'YYYY-MM-DD')");
    expect(sqlParameterLiteral({ kind: "timestamp", value: "2025-01-02 12:34:56.789" }, ob)).toBe("TO_TIMESTAMP('2025-01-02 12:34:56.789', 'YYYY-MM-DD HH24:MI:SS.FF')");
    expect(sqlParameterLiteral({ kind: "oracle:Local", value: "2025-01-02 12:34:56" }, ob)).toBe("TO_TIMESTAMP('2025-01-02 12:34:56', 'YYYY-MM-DD HH24:MI:SS')");
    expect(sqlParameterLiteral({ kind: "date", value: " " }, ob)).toBe("NULL");
  });
  it("inserts one quoted value with literal replacement markers", () => {
    expect(substituteSqlParameters("SELECT :birth FROM dual", { birth: { kind: "oracle:Birth date", value: "O'Reilly $&" } }, options)).toBe("SELECT TO_DATE('O''Reilly $&', 'YYYY-MM-DD HH24:MI:SS') FROM dual");
    expect(sqlParameterLiteral({ kind: "timestamp", value: " " }, options)).toBe("NULL");
    expect(sqlParameterLiteral({ kind: "oracle:Birth date", value: " " }, options)).toBe("NULL");
  });
  it("never applies stale custom rules or Oracle literals to another database", () => {
    expect(sqlParameterLiteral({ kind: "oracle:gone", value: "x" }, options)).toBe("'x'");
    expect(sqlParameterLiteral({ kind: "timestamp", value: "x" }, { databaseType: "mysql" })).toBe("'x'");
    expect(sqlParameterLiteral({ kind: "oracle:Birth date", value: "x" }, { ...options, databaseType: "postgres" })).toBe("'x'");
  });
  it("validates transfers and rejects arbitrary SQL, ambiguous names and multiple slots", () => {
    expect(validOracleParameterRules([rule, { name: "Local", template: "TO_TIMESTAMP({value}, 'YYYY-MM-DD HH24:MI:SS.FF3')" }])).toBe(true);
    expect(validOracleParameterRules([rule, { ...rule, name: "birth DATE" }])).toBe(false);
    for (const template of ["CAST({value} AS DATE)", "CAST({value} AS TIMESTAMP(3))", "TIMESTAMP '{value}'", "TIMESTAMP {value}; SELECT 1", "TO_DATE({value}, {value})", "TO_DATE({VALUE}, 'YYYY')", "other({value})"]) {
      const bad = { ...rule, template };
      expect(validOracleParameterRules([bad])).toBe(false);
      expect(sqlParameterLiteral({ kind: "oracle:Birth date", value: "x" }, { ...options, oracleParameterRules: [bad] })).toBe("'x'");
    }
    expect(normalizeOracleParameterRules([rule, rule, null, { ...rule, name: "DATE" }])).toEqual([rule]);
  });
});
