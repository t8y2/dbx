import { describe, expect, it } from "vitest";
import { parseSqlGlobalVariables } from "@/lib/sql/sqlGlobalVariables";
import { substituteSqlGlobalVariables } from "@/lib/sql/sqlParameters";

describe("本机SQL全局变量", () => {
  it("按行配置、忽略空行，名称不区分大小写", () => {
    expect(parseSqlGlobalVariables(" Dev = demo_app\r\n\n租户=42\n")).toEqual(
      new Map([
        ["dev", "demo_app"],
        ["租户", "42"],
      ]),
    );
    expect(parseSqlGlobalVariables("")).toEqual(new Map());
  });

  it.each(["dev=", "=bad", "1a=v", "bad", "a=x\nA=y", "a=b; SELECT 2", "a=b c", "a=-1", "a='b'", "a=${b}"])("不接受无效或有歧义的配置 %s", (source) => {
    expect(parseSqlGlobalVariables(source)).toBeNull();
  });

  it("只替换启用的未加引号的花括号变量，保留其他参数", () => {
    const sql = "SELECT '${dev}', \"${dev}\", :dev, @dev, ${tenant}, ${other} FROM ${DEV}.orders /* ${dev} */ -- ${dev}";
    const values = new Map([
      ["dev", "demo"],
      ["tenant", "42"],
    ]);
    expect(substituteSqlGlobalVariables(sql, values, { databaseType: "mysql" })).toBe("SELECT '${dev}', \"${dev}\", :dev, @dev, 42, ${other} FROM demo.orders /* ${dev} */ -- ${dev}");
    expect(substituteSqlGlobalVariables(sql, values, { databaseType: "mysql", enabledSyntaxes: ["named"] })).toBe(sql);
  });

  it("保护方言字符串、带方括号的参数和同名MyBatis参数", () => {
    const values = new Map([["dev", "demo"]]);
    const sql = "SELECT $$${dev}$$, ${dev}, #{dev}, [${dev}]";
    expect(substituteSqlGlobalVariables(sql, values, { databaseType: "postgres" })).toBe("SELECT $$${dev}$$, demo, #{dev}, [${dev}]");
  });
});
