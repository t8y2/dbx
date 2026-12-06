import { describe, expect, it } from "vitest";
import { mysqlDdlCollations, unsupportedMysqlDdlCollations } from "../queryResultTransferDdl";

describe("MySQL transfer collation compatibility", () => {
  const ddl = "CREATE TABLE t (`utf8mb4_0900_ai_ci` TEXT COLLATE 'utf8mb4_0900_ai_ci' DEFAULT 'COLLATE utf8mb4_0900_ai_ci', b TEXT COLLATE `utf8mb4_bin`) DEFAULT CHARSET=utf8mb4 COLLATE=UTF8MB4_0900_AI_CI COMMENT='utf8mb4_0900_ai_ci'; -- COLLATE utf8mb4_0900_ai_ci";

  it("reports missing source rules even when related rules are available", () => {
    expect(unsupportedMysqlDdlCollations(ddl, ["utf8mb4_unicode_ci", "utf8mb4_unicode_520_ci", "utf8mb4_bin"])).toEqual(["utf8mb4_0900_ai_ci"]);
    expect(mysqlDdlCollations(ddl)).toEqual(["utf8mb4_0900_ai_ci", "utf8mb4_bin"]);
  });

  it("preserves the source byte-for-byte when supported", () => {
    expect(unsupportedMysqlDdlCollations(ddl, ["UTF8MB4_0900_AI_CI", "utf8mb4_bin"])).toEqual([]);
  });

  it("does not guess replacements for case-sensitive or language-specific rules", () => {
    const sql = "CREATE TABLE t (v TEXT COLLATE utf8mb4_0900_as_cs) COLLATE=utf8mb4_de_pb_0900_ai_ci";
    expect(unsupportedMysqlDdlCollations(sql, ["utf8mb4_unicode_ci"])).toEqual(["utf8mb4_0900_as_cs", "utf8mb4_de_pb_0900_ai_ci"]);
  });

  it("does not query metadata for collation-like text in data", () => {
    expect(mysqlDdlCollations("CREATE TABLE t (`collate` TEXT DEFAULT 'COLLATE utf8mb4_0900_ai_ci') -- COLLATE utf8mb4_0900_ai_ci")).toEqual([]);
  });
});
