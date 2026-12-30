import { expect, it } from "vitest";
import { sqlSnippetDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { buildSqlCompletionItems, getSqlFunctionSignatureHelp } from "@/lib/sql/sqlCompletion";
import { customSqlFunctionsForEditor, parseCustomSqlFunctions } from "@/lib/sql/customSqlFunctions";

it("validates function signatures line by line and uses the last definition per database", () => {
  const { signatures, invalidLines } = parseCustomSqlFunctions("MySQL:foo(arg)\r\nmysql: FOO(文档, path_2)\n\npostgres:foo()\nunknown:foo()\nmysql:f(a,)\nmysql:f(${a})\nmysql:f();SELECT 1");
  expect(invalidLines).toEqual([5, 6, 7, 8]);
  expect(signatures.get("mysql")).toEqual(new Map([["FOO", ["文档", "path_2"]]]));
  expect(signatures.get("postgres")?.get("FOO")).toEqual([]);
});

it.each([
  [{ db_type: "kingbase", database_info: { compatibilityMode: "pg" } }, "postgres"],
  [{ db_type: "kingbase", database_info: { compatibilityMode: "oracle" } }, "oracle"],
  [{ db_type: "kingbase", database_info: { compatibilityMode: "sqlserver" } }, "sqlserver"],
  [{ db_type: "kingbase", database_info: { compatibilityMode: "mysql" } }, "mysql"],
  [{ db_type: "gbase" }, "mysql"],
  [{ db_type: "gbase8s" }, "informix"],
  [{ db_type: "jdbc", jdbc_driver_class: "com.mysql.cj.jdbc.Driver" }, "mysql"],
] as const)("prefers functions configured for %o without affecting native %s editors", (connection, expectedType) => {
  const databaseType = sqlSnippetDatabaseTypeForConnection(connection);
  expect(databaseType).toBe(expectedType);
  const { signatures, invalidLines } = parseCustomSqlFunctions(`${expectedType}:SCORE(fallback)\n${expectedType}:GENERIC(doc)\n${connection.db_type}:SCORE(doc, path)\n${connection.db_type}:LOCAL_SCORE(doc)`);
  expect(invalidLines).toEqual([]);
  const customFunctions = customSqlFunctionsForEditor(signatures, connection.db_type, databaseType);
  const sql = "SELECT SCO";
  const items = buildSqlCompletionItems(sql, sql.length, { databaseType, customFunctions, tables: [], columnsByTable: new Map() });
  expect(items.filter((item) => item.label === "SCORE")).toMatchObject([{ apply: "SCORE(${doc}, ${path})" }]);
  const call = "SELECT SCORE(value, ";
  expect(getSqlFunctionSignatureHelp(call, call.length, databaseType, undefined, { customFunctions })).toMatchObject({ parameters: ["doc", "path"], activeParameter: 1 });
  expect(customFunctions.get(expectedType)?.get("LOCAL_SCORE")).toEqual(["doc"]);
  expect(customFunctions.get(expectedType)?.get("GENERIC")).toEqual(["doc"]);
  expect(signatures.get(expectedType)?.has("LOCAL_SCORE")).toBe(false);
  expect(signatures.get(expectedType)?.get("SCORE")).toEqual(["fallback"]);
});

it("does not apply MySQL hints to database products using MySQL as the transport", () => {
  const { signatures } = parseCustomSqlFunctions("mysql:MY_FUNC(x)");
  const dialect = sqlSnippetDatabaseTypeForConnection({ db_type: "mysql", driver_profile: "doris" });
  expect(customSqlFunctionsForEditor(signatures, "mysql", dialect).get("doris")).toBeUndefined();
});
