import { describe, expect, it } from "vitest";
import { parseSqlGlobalVariables } from "@/lib/sql/sqlGlobalVariables";
import { extractSqlParameters, substituteSqlGlobalVariables, substituteSqlParameters } from "@/lib/sql/sqlParameters";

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

describe("MyBatis块内的本机全局变量", () => {
  const globals = new Map([
    ["tenant", "42"],
    ["id", "900"],
    ["idx", "800"],
  ]);
  const options = { databaseType: "mysql" } as const;

  it("只剩全局变量时直接渲染完整WHERE，保留转义的比较运算", () => {
    const sql = "SELECT * FROM orders <where> AND tenant_id &lt;= ${tenant} </where>";
    expect(substituteSqlGlobalVariables(sql, globals, options)).toBe("SELECT * FROM orders WHERE tenant_id <= 42");
  });

  it("嵌套循环仅替换外部变量，集合、循环项和索引留给原参数渲染", () => {
    const sql = 'SELECT * FROM orders <where> AND (tenant, id, seq) IN <foreach collection="ids" item="id" index="idx" open="(" separator="," close=")">(${tenant}, ${id}, ${idx})</foreach> AND status = #{status} </where>';
    const result = substituteSqlGlobalVariables(sql, globals, options);
    expect(result).toBe(sql.replace("${tenant}", "42"));
    expect(extractSqlParameters(result, options)).toEqual(["ids", "status"]);
    expect(substituteSqlParameters(result, { ids: { kind: "number", value: "3,5" }, status: { kind: "string", value: "ok" } }, options)).toBe("SELECT * FROM orders WHERE (tenant, id, seq) IN ((42, 3, 0),(42, 5, 1)) AND status = 'ok'");
  });

  it("内层循环继承外层局部名，离开循环后恢复同名全局变量", () => {
    const sql = '<foreach collection="rows" item="id"><foreach collection="cols" item="idx">${id} + ${idx} + ${tenant}</foreach></foreach> + ${id}';
    const expected = '<foreach collection="rows" item="id"><foreach collection="cols" item="idx">${id} + ${idx} + 42</foreach></foreach> + 900';
    expect(substituteSqlGlobalVariables(sql, globals, options)).toBe(expected);
  });

  it("保留XML属性、字符串、注释和未配置变量，并遵循语法开关", () => {
    const sql = '<foreach collection="ids" item="id" separator=" > ${tenant} "> ${tenant} + ${unknown} + \'${tenant}\' /* ${tenant} */ </foreach>';
    expect(substituteSqlGlobalVariables(sql, globals, options)).toBe(sql.replace("> ${tenant} +", "> 42 +"));
    expect(substituteSqlGlobalVariables(sql, globals, { enabledSyntaxes: ["mybatis"] })).toBe(sql);
  });
});
