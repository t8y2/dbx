import { expect, it } from "vitest";
import { parseCustomSqlFunctions } from "@/lib/sql/customSqlFunctions";

it("validates function signatures line by line and uses the last definition per database", () => {
  const { signatures, invalidLines } = parseCustomSqlFunctions("MySQL:foo(arg)\r\nmysql: FOO(文档, path_2)\n\npostgres:foo()\nunknown:foo()\nmysql:f(a,)\nmysql:f(${a})\nmysql:f();SELECT 1");
  expect(invalidLines).toEqual([5, 6, 7, 8]);
  expect(signatures.get("mysql")).toEqual(new Map([["FOO", ["文档", "path_2"]]]));
  expect(signatures.get("postgres")?.get("FOO")).toEqual([]);
});
