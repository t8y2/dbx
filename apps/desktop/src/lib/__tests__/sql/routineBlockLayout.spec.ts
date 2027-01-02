import { describe, expect, it } from "vitest";
import { formatSqlText } from "@/lib/sql/sqlFormatter";
import { alignRoutineStatements, indentRoutineBlocks } from "@/lib/sql/routineBlockLayout";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

function tokenStream(sql: string, dialect: string): string[] {
  return tokenizeSqlSemantic(sql, dialect).map((tokenValue) => tokenValue.normalized);
}

const issueProcedure = `CREATE PROCEDURE AAA AS BEGIN
SELECT *
FROM SysUser su IF EXISTS (SELECT TOP 1 1 FROM SysUser su2) BEGIN PRINT '123';

END END`;

describe("routine block layout", () => {
  it("indents the body of a T-SQL procedure", async () => {
    expect(await formatSqlText(issueProcedure, "sqlserver")).toBe(["CREATE PROCEDURE AAA", "AS", "BEGIN", "  SELECT *", "  FROM SysUser su", "  IF EXISTS (SELECT TOP 1 1 FROM SysUser su2)", "  BEGIN", "    PRINT '123';", "  END", "END"].join("\n"));
  });

  it("follows the configured indent width", async () => {
    const formatted = await formatSqlText(issueProcedure, "sqlserver", { tabWidth: 4 });

    expect(formatted).toContain("\n    SELECT *");
    expect(formatted).toContain("\n        PRINT '123';");
    expect(formatted).toContain("\n    END\nEND");
  });

  it("indents with tabs when the settings ask for tabs", async () => {
    const formatted = await formatSqlText(issueProcedure, "sqlserver", { useTabs: true, tabWidth: 4 });

    expect(formatted).toContain("\n\tSELECT *");
    expect(formatted).toContain("\n\t\tPRINT '123';");
  });

  it.each([
    ["sqlserver", issueProcedure],
    ["oracle", "CREATE OR REPLACE PROCEDURE p(x IN NUMBER) AS BEGIN IF x > 0 THEN DBMS_OUTPUT.PUT_LINE('pos'); ELSE DBMS_OUTPUT.PUT_LINE('neg'); END IF; END;"],
    ["mysql", "CREATE PROCEDURE p() BEGIN SELECT 1; END"],
  ])("keeps every token of a %s routine", async (dialect, sql) => {
    const formatted = await formatSqlText(sql, dialect);

    expect(tokenStream(formatted, dialect)).toEqual(tokenStream(sql, dialect));
  });

  it("is idempotent", async () => {
    const once = await formatSqlText(issueProcedure, "sqlserver");

    expect(await formatSqlText(once, "sqlserver")).toBe(once);
  });

  it("preserves the end of MySQL hash comments before a routine header", () => {
    const sql = "# keep this comment\nCREATE PROCEDURE p() BEGIN SELECT 1; END;";
    const formatted = indentRoutineBlocks(sql, "mysql", 2, false);

    expect(formatted).toMatch(/^# keep this comment\nCREATE PROCEDURE/);
    expect(tokenStream(formatted, "mysql")).toEqual(tokenStream(sql, "mysql"));
  });

  it("keeps a CASE expression on the line its clause produced", async () => {
    const formatted = await formatSqlText("CREATE PROCEDURE p AS BEGIN SELECT CASE WHEN a = 1 THEN 'x' ELSE 'y' END AS label FROM t; END", "sqlserver");

    expect(formatted).toContain("SELECT CASE WHEN a = 1 THEN 'x' ELSE 'y' END AS label");
    expect(formatted.endsWith("\nEND")).toBe(true);
  });

  it("does not nest the statements after BEGIN TRANSACTION", async () => {
    const formatted = await formatSqlText("CREATE PROCEDURE p AS BEGIN BEGIN TRANSACTION; UPDATE t SET a = 1; COMMIT; END", "sqlserver");

    expect(formatted).toBe(["CREATE PROCEDURE p", "AS", "BEGIN", "  BEGIN TRANSACTION;", "  UPDATE t SET a = 1;", "  COMMIT;", "END"].join("\n"));
  });

  it("keeps BEGIN TRY / END CATCH together and nests their bodies", async () => {
    const formatted = await formatSqlText("CREATE PROCEDURE p AS BEGIN BEGIN TRY SELECT 1; END TRY BEGIN CATCH SELECT 2; END CATCH END", "sqlserver");

    expect(formatted).toContain("\n  BEGIN TRY\n");
    expect(formatted).toContain("\n  END TRY\n");
    expect(formatted).toContain("\n  BEGIN CATCH\n");
    expect(formatted).toContain("\n  END CATCH\n");
  });

  it("indents a PL/SQL IF ... THEN body and its ELSE branch", async () => {
    const formatted = await formatSqlText("CREATE OR REPLACE PROCEDURE p AS BEGIN IF x > 0 THEN DBMS_OUTPUT.PUT_LINE('pos'); ELSE DBMS_OUTPUT.PUT_LINE('neg'); END IF; END;", "oracle");

    expect(formatted).toBe(["CREATE OR REPLACE PROCEDURE p", "AS", "BEGIN", "  IF x > 0 THEN", "    DBMS_OUTPUT.PUT_LINE('pos');", "  ELSE", "    DBMS_OUTPUT.PUT_LINE('neg');", "  END IF;", "END;"].join("\n"));
  });

  it("collapses a signature the clause layout split one token per line", () => {
    const split = ["CREATE", "OR", "REPLACE", "PROCEDURE", "p", "(x IN NUMBER)", "AS", "BEGIN", "SELECT 1;", "END;"].join("\n");

    expect(indentRoutineBlocks(split, "oracle", 2, false)).toBe(["CREATE OR REPLACE PROCEDURE p (x IN NUMBER)", "AS", "BEGIN", "  SELECT 1;", "END;"].join("\n"));
  });

  it("leaves input that is not a routine definition alone", () => {
    for (const sql of ["SELECT 1", "BEGIN TRANSACTION;\nSELECT 1;\nCOMMIT;", "CREATE TABLE t (a int)", "CREATE PROCEDURE p AS SELECT 1"]) {
      expect(indentRoutineBlocks(sql, "sqlserver", 2, false)).toBe(sql);
    }
  });
});

describe("Oracle package layout #13650", () => {
  const sql =
    "create or replace package body pkg is procedure p(p_date in date default sysdate) is cursor goods_cur is select * from goods for update; v_count number; v_log varchar2(200); begin v_count := 1; insert into logs(id, log) values(v_count,v_log); end p; procedure q is begin null; end q; end pkg;";

  it.each([false, true])("indents member signatures, declarations and named ends (custom rules=%s)", async (customRulesEnabled) => {
    const options = { customRulesEnabled };
    const result = await formatSqlText(sql, "oracle", options);
    expect(result).toMatch(/^CREATE OR replace PACKAGE BODY pkg IS\n  PROCEDURE p .* IS\n/);
    expect(result).toContain("\n    CURSOR goods_cur IS\n      SELECT *\n      FROM goods\n      FOR UPDATE;\n    v_count number;");
    expect(result).toContain("\n  BEGIN\n    v_count := 1;");
    expect(result).toContain("\n  END p;\n  PROCEDURE q IS\n  BEGIN\n    NULL;\n  END q;\nEND pkg;");
    expect(tokenStream(result, "oracle")).toEqual(tokenStream(sql, "oracle"));
    expect(await formatSqlText(result, "oracle", options)).toBe(result);
  });

  it("keeps package initialization outside member bodies", async () => {
    const source = "create or replace package body pkg is procedure p is begin null; end p; begin p; end pkg;";
    const result = await formatSqlText(source, "oracle");
    expect(result).toContain("\n  END p;\nBEGIN\n  p;\nEND pkg;");
    expect(tokenStream(result, "oracle")).toEqual(tokenStream(source, "oracle"));
    expect(await formatSqlText(result, "oracle")).toBe(result);
  });
});

describe("Oracle package boundaries #13650", () => {
  it.each([2, 4] as const)("keeps quoted member ends and nested blocks with indent=%s", async (tabWidth) => {
    const source = 'create or replace package body "Pkg" is procedure "Run" is v number; begin if v > 0 then begin null; end; else null; end if; end "Run"; end "Pkg";';
    const result = await formatSqlText(source, "oracle", { tabWidth });
    expect(result).toContain(`\n${" ".repeat(tabWidth)}END "Run";\nEND "Pkg";`);
    expect(tokenStream(result, "oracle")).toEqual(tokenStream(source, "oracle"));
    expect(await formatSqlText(result, "oracle", { tabWidth })).toBe(result);
  });
});

describe("过程块内的表格式右对齐", () => {
  it.each(["oracle", "dameng"] as const)("按块对齐%s包体成员的查询、声明和赋值", async (dialect) => {
    const source = "CREATE OR REPLACE PACKAGE BODY pkg IS PROCEDURE p IS x NUMBER; v_total NUMBER; BEGIN IF x > 0 THEN LOOP SELECT a.id, SUM(a.qty) INTO x, v_total FROM items a WHERE a.id > 0 AND a.code NOT LIKE 'Y%' GROUP BY a.id; x := 1; v_total := 2; END LOOP; END IF; END p; END pkg;";
    const options = { indentStyle: "tabularRightFirstKeyword" as const };
    const result = await formatSqlText(source, dialect, options);
    expect(result).toContain("\n    x       NUMBER;\n    v_total NUMBER;");
    expect(result).toContain("\n        SELECT");
    expect(result).toContain("\n          FROM items a\n         WHERE");
    expect(result).toContain("\n           AND");
    expect(result).toContain("\n         GROUP BY");
    expect(result).toContain("\n        x       := 1;\n        v_total := 2;");
    expect(result).toContain("\n      END LOOP;\n    END IF;\n  END p;\nEND pkg;");
    expect(tokenStream(result, dialect)).toEqual(tokenStream(source, dialect));
    expect(await formatSqlText(result, dialect, options)).toBe(result);
  });
});

describe("过程内SQL的自定义规则与隔离", () => {
  it.each(["oracle", "dameng"] as const)("保留%s注释和字符串，按已有选项合并投影", async (dialect) => {
    const source = "CREATE PROCEDURE p IS BEGIN /* SELECT x FROM y; */ SELECT a.id, SUM(a.qty) FROM items a WHERE a.label = 'FROM x; END' AND a.qty > 0 GROUP BY a.id; END p;";
    const options = { indentStyle: "tabularRightFirstKeyword", customRulesEnabled: true, selectListLayout: "singleLine" } as const;
    const result = await formatSqlText(source, dialect, options);
    expect(result).toContain("\n  SELECT a.id, SUM(a.qty)\n    FROM items a\n   WHERE");
    expect(tokenStream(result, dialect)).toEqual(tokenStream(source, dialect));
    expect(await formatSqlText(result, dialect, options)).toBe(result);
  });

  it("不跨注释对齐，默认布局与普通SQL维持原状", async () => {
    const source = "CREATE FUNCTION f RETURN NUMBER IS v NUMBER; /* 注释 */ result_count NUMBER; BEGIN SELECT COUNT(*) INTO v FROM items WHERE id > 0; RETURN v; END f;";
    const standard = await formatSqlText(source, "oracle");
    expect(standard).toContain("\n  FROM items");
    const result = await formatSqlText(source, "oracle", { indentStyle: "tabularRightFirstKeyword", useTabs: true });
    expect(result).toContain("\n\tv NUMBER;");
    expect(result).toContain("\n\t  FROM items");
    expect(tokenStream(result, "oracle")).toEqual(tokenStream(source, "oracle"));
  });
});

describe("过程排版的方言与回退边界", () => {
  const options = { indentStyle: "tabularRightFirstKeyword" } as const;

  it.each(["oracle", "dameng"] as const)("按声明位置识别%s的不同数据类型", async (dialect) => {
    const sql = "CREATE PROCEDURE p IS x INT; v_sum NUMERIC(10,2); tax DECIMAL(8,2); msg NVARCHAR2(30); k CONSTANT INT := 2; rec items%ROWTYPE; ref_id items.id%TYPE; obj app.kind; BEGIN NULL; END;";
    const result = await formatSqlText(sql, dialect, options);
    expect(result).toMatch(/\n  x {6}INT;\n  v_sum {2}NUMERIC/i);
    expect(result).toMatch(/\n  tax {4}DECIMAL/i);
    expect(result).toMatch(/\n  msg {4}NVARCHAR2/i);
    expect(result).toMatch(/\n  k {6}CONSTANT/i);
    expect(result).toMatch(/\n  rec {4}items/i);
    expect(result).toMatch(/\n  ref_id items/i);
    expect(result).toMatch(/\n  obj {4}app.kind/i);
    expect(tokenStream(result, dialect)).toEqual(tokenStream(sql, dialect));
    expect(await formatSqlText(result, dialect, options)).toBe(result);
  });

  it.each(["oracle", "dameng"] as const)("保持%s内嵌查询的数据库链接和独立排版一致", async (dialect) => {
    const query = "SELECT id FROM items@remote WHERE id > 0 AND qty > 1;";
    const source = "CREATE PROCEDURE p IS BEGIN " + query + " END;";
    const expected = await formatSqlText(query, dialect, options);
    const result = await formatSqlText(source, dialect, options);
    expect(result).toContain("\n  " + expected.replaceAll("\n", "\n  "));
    expect(result).not.toContain("__DBX_SQL_DBLINK_");
    expect(await formatSqlText(result, dialect, options)).toBe(result);
  });

  it.each(["oracle", "dameng"] as const)("自定义投影保留%s的限定链接与引号", async (dialect) => {
    const source = 'CREATE PROCEDURE p IS BEGIN SELECT id, qty FROM sales.items@"Remote Link" WHERE qty > 0; END;';
    const settings = { ...options, customRulesEnabled: true, collapseShortStatements: false, selectListLayout: "singleLine" as const };
    const result = await formatSqlText(source, dialect, settings);
    expect(result).toContain('\n  SELECT id, qty\n    FROM sales.items@"Remote Link"\n   WHERE qty > 0;');
    expect(await formatSqlText(result, dialect, settings)).toBe(result);
  });

  it.each(["oracle", "dameng"] as const)("触发器注释和字符串不改变%s的布局", async (dialect) => {
    const trigger = "CREATE TRIGGER trg BEFORE INSERT ON items BEGIN /* sample */ v := 'sample'; x := 1; v_total := 2; SELECT id FROM items WHERE id > 0; END;";
    const expected = await formatSqlText(trigger, dialect, options);
    for (const source of [trigger.replace("sample", "procedure"), trigger.replace("'sample'", "'package'")]) {
      expect((await formatSqlText(source, dialect, options)).replace(/procedure|package/g, "sample")).toBe(expected);
    }
  });

  it("跨行词元不二次排版，词元变化和解析失败保留块布局", async () => {
    const sql = "CREATE PROCEDURE p IS\nBEGIN\n  SELECT 'a\nb' FROM items;\n  SELECT /* x\ny */ id FROM items;\n  SELECT 1 FROM dual;\n  SELECT 2 FROM dual;\nEND;";
    const calls: string[] = [];
    const result = await alignRoutineStatements(sql, async (statement) => {
      calls.push(statement);
      return statement.includes("1") ? "SELECT 9 FROM dual;" : null;
    });
    expect(calls).toEqual(["SELECT 1 FROM dual;", "SELECT 2 FROM dual;"]);
    expect(result).toBe(sql);
  });

  it("达梦默认模式保留原来的过程布局", async () => {
    const sql = "CREATE PROCEDURE p AS BEGIN x := 1; v_total := 2; SELECT id FROM items WHERE id > 0; END;";
    expect(await formatSqlText(sql, "dameng")).toBe("CREATE PROCEDURE p\nAS\nBEGIN\n  x := 1;\n  v_total := 2;\n  SELECT\n  id\n  FROM items\n  WHERE\n  id > 0;\nEND;");
  });
});

it("声明对齐在游标和BEGIN处分组，不改执行块内的语句间距", async () => {
  const sql = "CREATE PROCEDURE p IS a INT; v_qty app.qty_type; CURSOR cur IS SELECT id FROM orders; b items%ROWTYPE; v_sum DECIMAL; BEGIN OPEN cur; CLOSE cur; END;";
  const options = { indentStyle: "tabularRightFirstKeyword" } as const;
  const result = await formatSqlText(sql, "oracle", options);
  expect(result).toMatch(/\n  a {5}INT;\n  v_qty app.qty_type;\n  CURSOR cur IS/i);
  expect(result).toMatch(/\n  b {5}items.*;\n  v_sum DECIMAL;\nBEGIN\n  OPEN cur;\n  CLOSE cur;/i);
  expect(await formatSqlText(result, "oracle", options)).toBe(result);
});

it.each(["oracle", "dameng"] as const)("为混合%s脚本内的后续过程和包体保留右对齐与独立斜线", async (dialect) => {
  const preceding = "SELECT 1 FROM dual;";
  const procedure = "CREATE PROCEDURE p IS v_id NUMBER; BEGIN SELECT id INTO v_id FROM items WHERE id > 0; END p;";
  const packageBody = "CREATE PACKAGE BODY pkg AS PROCEDURE q IS v_id NUMBER; BEGIN SELECT id INTO v_id FROM orders WHERE id > 0; END q; END pkg;";
  const following = "SELECT 2 FROM dual;";
  const source = `${preceding}\n-- routine comment\n${procedure}\n/\n${packageBody}\n/\n${following}`;
  const options = { indentStyle: "tabularRightFirstKeyword" as const };
  const formatted = await formatSqlText(source, dialect, options);

  expect(formatted).toContain(await formatSqlText(preceding, dialect, options));
  expect(formatted).toContain((await formatSqlText(procedure, dialect, options)) + "\n/");
  expect(formatted).toContain((await formatSqlText(packageBody, dialect, options)) + "\n/");
  expect(formatted).toContain(await formatSqlText(following, dialect, options));
  expect(tokenStream(formatted, dialect)).toEqual(tokenStream(source, dialect));
  expect(await formatSqlText(formatted, dialect, options)).toBe(formatted);
});

describe("首关键字右对齐的嵌套声明和语句设置", () => {
  const options = { indentStyle: "tabularRightFirstKeyword" } as const;

  it.each(["oracle", "dameng"] as const)("%s包体在子程序结束后恢复同层声明对齐", async (dialect) => {
    const source = "CREATE PACKAGE BODY pkg IS PROCEDURE p IS a NUMBER; inner_qty INT; BEGIN NULL; END p; long_name NUMBER; b NUMBER; BEGIN NULL; END pkg;";
    const result = await formatSqlText(source, dialect, options);
    expect(result).toContain("\n    a         NUMBER;\n    inner_qty INT;");
    expect(result).toContain("\n  END p;\n  long_name NUMBER;\n  b         NUMBER;\nBEGIN");
    expect(tokenStream(result, dialect)).toEqual(tokenStream(source, dialect));
    expect(await formatSqlText(result, dialect, options)).toBe(result);
  });

  it.each(["oracle", "dameng"] as const)("%s外层过程在嵌套子程序之后继续对齐声明", async (dialect) => {
    const source = "CREATE PROCEDURE outer_p AS PROCEDURE inner_p IS x INT; inside_qty INT; BEGIN IF x > 0 THEN NULL; END IF; END inner_p; outer_qty INT; y INT; BEGIN OPEN cur; CLOSE cur; END outer_p;";
    const result = await formatSqlText(source, dialect, options);
    expect(result).toContain("\n    x          INT;\n    inside_qty INT;");
    expect(result).toContain("\n  END inner_p;\n  outer_qty INT;\n  y         INT;\nBEGIN\n  OPEN cur;\n  CLOSE cur;");
    expect(tokenStream(result, dialect)).toEqual(tokenStream(source, dialect));
    expect(await formatSqlText(result, dialect, options)).toBe(result);
  });

  it.each(["oracle", "dameng"] as const)("%s内嵌查询的前置逗号与逻辑运算符换行和独立查询一致", async (dialect) => {
    const settings = { ...options, commaPosition: "before", logicalOperatorNewline: "none" } as const;
    const query = "SELECT id, qty FROM items@remote WHERE id > 0 AND qty > 1;";
    const source = "CREATE PROCEDURE p IS BEGIN " + query + " END;";
    const expected = await formatSqlText(query, dialect, settings);
    expect(expected).toMatch(/\n +, qty/);
    expect(expected).toContain("id > 0 AND qty > 1");
    const result = await formatSqlText(source, dialect, settings);
    expect(result).toContain("\n  " + expected.replaceAll("\n", "\n  "));
    expect(tokenStream(result, dialect)).toEqual(tokenStream(source, dialect));
    expect(await formatSqlText(result, dialect, settings)).toBe(result);
  });
});

it("自定义规则下内嵌SQL沿用独立查询布局，字符串和注释中的逗号与AND不变", async () => {
  const query = "SELECT id, qty FROM items WHERE label = 'A, AND B' /* keep, AND */ AND qty > 1;";
  const settings = { indentStyle: "tabularRightFirstKeyword", customRulesEnabled: true, collapseShortStatements: false, commaPosition: "before", logicalOperatorNewline: "none", useTabs: true } as const;
  const source = "CREATE PROCEDURE p IS BEGIN " + query + " END;";
  const expected = await formatSqlText(query, "oracle", settings);
  const result = await formatSqlText(source, "oracle", settings);
  expect(result).toContain("\n\t" + expected.replaceAll("\n", "\n\t"));
  expect(tokenStream(result, "oracle")).toEqual(tokenStream(source, "oracle"));
  expect(await formatSqlText(result, "oracle", settings)).toBe(result);
});

describe("SQL Server routine and script formatting #18828", () => {
  const demoCleanupProcedure = `CREATE OR ALTER PROCEDURE dbo.DemoCleanup
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @DryRun BIT = 1;  -- 1 = report only, 0 = delete
    DECLARE @Keep INT = 5;    -- rows to keep

    IF NOT EXISTS (SELECT 1 FROM dbo.Jobs WHERE type = 'D' AND id > 1)
        THROW 50001, N'Nothing to do.', 1;

    DECLARE @Start datetime = GETDATE(),
            @Name sysname;

    UPDATE dbo.Jobs
    SET status = 1
    WHERE id = @Keep;
END`;

  const expectedDemoCleanup = [
    "CREATE OR ALTER PROCEDURE dbo.DemoCleanup",
    "AS",
    "BEGIN",
    "  SET NOCOUNT ON;",
    "  DECLARE @DryRun BIT = 1; -- 1 = report only, 0 = delete",
    "  DECLARE @Keep INT = 5; -- rows to keep",
    "  IF NOT EXISTS (",
    "    SELECT",
    "      1",
    "    FROM dbo.Jobs",
    "    WHERE",
    "      type = 'D'",
    "      AND id > 1",
    "  )",
    "    THROW 50001, N'Nothing to do.', 1;",
    "  DECLARE @Start datetime = GETDATE(),",
    "    @Name sysname;",
    "  UPDATE dbo.Jobs",
    "  SET",
    "    status = 1",
    "  WHERE",
    "    id = @Keep;",
    "END",
  ].join("\n");

  it("preserves intra-statement indentation, SET/THROW/DECLARE layout, trailing comments and identifier case", async () => {
    const formatted = await formatSqlText(demoCleanupProcedure, "sqlserver");

    expect(formatted).toBe(expectedDemoCleanup);
    expect(tokenStream(formatted, "sqlserver")).toEqual(tokenStream(demoCleanupProcedure, "sqlserver"));
    expect(await formatSqlText(formatted, "sqlserver")).toBe(formatted);
  });

  it("indents ALTER PROCEDURE bodies the same way as CREATE OR ALTER PROCEDURE", async () => {
    const alterSql = demoCleanupProcedure.replace("CREATE OR ALTER PROCEDURE", "ALTER PROCEDURE");
    const formatted = await formatSqlText(alterSql, "sqlserver");

    expect(formatted).toBe(expectedDemoCleanup.replace("CREATE OR ALTER PROCEDURE", "ALTER PROCEDURE"));
    expect(tokenStream(formatted, "sqlserver")).toEqual(tokenStream(alterSql, "sqlserver"));
    expect(await formatSqlText(formatted, "sqlserver")).toBe(formatted);
  });

  it("respects tabWidth and useTabs for nested T-SQL statements", async () => {
    const spaced = await formatSqlText(demoCleanupProcedure, "sqlserver", { tabWidth: 4 });
    expect(spaced).toContain("\n    SET NOCOUNT ON;");
    expect(spaced).toContain("\n        THROW 50001, N'Nothing to do.', 1;");
    expect(spaced).toContain("\n    DECLARE @Start datetime = GETDATE(),\n        @Name sysname;");
    expect(spaced).toContain("\n    SET\n        status = 1");
    expect(await formatSqlText(spaced, "sqlserver", { tabWidth: 4 })).toBe(spaced);

    const tabbed = await formatSqlText(demoCleanupProcedure, "sqlserver", { useTabs: true, tabWidth: 4 });
    expect(tabbed).toContain("\n\tSET NOCOUNT ON;");
    expect(tabbed).toContain("\n\t\tTHROW 50001, N'Nothing to do.', 1;");
    expect(tabbed).toContain("\n\tDECLARE @Start datetime = GETDATE(),\n\t\t@Name sysname;");
    expect(await formatSqlText(tabbed, "sqlserver", { useTabs: true, tabWidth: 4 })).toBe(tabbed);
  });

  it("formats standalone T-SQL scripts cleanly without splitting SET / THROW / DECLARE or uppercasing type", async () => {
    const script = [
      "SET NOCOUNT ON;",
      "SET @DryRun = 1;",
      "DECLARE @Keep INT = 5;  -- rows to keep",
      "SELECT id FROM dbo.Jobs WHERE type = 'D' AND id > 1;",
      "THROW 50001, N'Nothing to do.', 1;",
      "DECLARE @Start datetime = GETDATE(), @Name sysname;",
      "UPDATE dbo.Jobs SET status = 1 WHERE id = @Keep;",
    ].join("\n");

    const formatted = await formatSqlText(script, "sqlserver");

    expect(formatted).toContain("SET NOCOUNT ON;");
    expect(formatted).toContain("SET @DryRun = 1;");
    expect(formatted).toContain("DECLARE @Keep INT = 5; -- rows to keep");
    expect(formatted).toContain("type = 'D'");
    expect(formatted).not.toContain("TYPE = 'D'");
    expect(formatted).toContain("THROW 50001, N'Nothing to do.', 1;");
    expect(formatted).toContain("DECLARE @Start datetime = GETDATE(), @Name sysname;");
    expect(formatted).toContain("UPDATE dbo.Jobs SET status = 1 WHERE id = @Keep;");
    expect(await formatSqlText(formatted, "sqlserver")).toBe(formatted);
  });

  it("still uppercases TYPE in DDL statements such as CREATE TYPE", async () => {
    const ddl = "create type dbo.IdList as table (id int);";
    const formatted = await formatSqlText(ddl, "sqlserver");

    expect(formatted).toMatch(/CREATE\s+TYPE dbo\.IdList/);
  });
});
