import { expect, it } from "vitest";
import { mysqlSessionScript, writeMysqlSessionScript } from "./mysqlSessionSetup";

it("opens and clears only representable native session options", () => {
  const source = "?loc=UTC&sessionVariables=%40batch%3D1%2C%40n%3D-42&charset=utf8mb4&time_zone=%2B08%3A00";
  const script = mysqlSessionScript(source);
  expect(script).toBe("SET NAMES utf8mb4;\nSET time_zone = '+08:00';\nSET @batch = 1;\nSET @n = -42;");
  expect(writeMysqlSessionScript(source, script!)).toBe(source);
  expect(writeMysqlSessionScript(source, "")).toBe("?loc=UTC");
});

it.each(["charset=utf8&CHARSET=utf8mb4", "sessionVariables=autocommit%3D0", "sessionVariables=%40qty%3Dfn()", "dataCharset=GBK", "time-zone=Asia%2FShanghai", "time_zone=%ZZ", "forceConnectionTimeZoneToSession=true"])("leaves unsupported settings in their original editor: %s", (url) => {
  expect(mysqlSessionScript(url)).toBeUndefined();
});

it.each(["SET NAMES utf8mb4; SELECT 1", "SET NAMES 'utf8mb4", "SET time_zone='+15:00'", "SET @v = NOW()", "SET @n=1;\nSET @N=2", "SET @@global.sql_mode=1", "SET autocommit=0", "SET @password=1", "USE archive"])("rejects unsupported input instead of keeping a partial script: %s", (sql) => {
  expect(writeMysqlSessionScript("loc=UTC", sql)).toBeUndefined();
});
