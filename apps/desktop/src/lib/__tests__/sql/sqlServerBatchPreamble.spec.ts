import { describe, expect, it } from "vitest";
import { alignSqlServerBatchResultsToStatements, isSqlServerSilentBatchStatement, isSqlServerVariablePreambleStatement, prependSqlServerBatchPreamble, splitSqlServerBatchPreamble, splitSqlServerGoBatches } from "@/lib/sql/sqlServerBatchPreamble";
import type { QueryResult } from "@/types/database";

function tabularResult(columns: string[] = ["id"]): QueryResult {
  return { columns, rows: [[1]], affected_rows: 0, execution_time_ms: 1 };
}

function statusResult(affectedRows = 0): QueryResult {
  return { columns: [], rows: [], affected_rows: affectedRows, execution_time_ms: 1 };
}

function messageResult(message: string): QueryResult {
  return { columns: ["Message"], rows: [[message]], affected_rows: 0, execution_time_ms: 1, server_message: true };
}

describe("sqlServerBatchPreamble", () => {
  describe("isSqlServerVariablePreambleStatement", () => {
    it("recognizes scalar DECLARE, SET @var, and variable-assignment SELECT statements", () => {
      expect(isSqlServerVariablePreambleStatement("DECLARE @so_num VARCHAR(50) = '07SO2608280001'")).toBe(true);
      expect(isSqlServerVariablePreambleStatement("DECLARE @a INT = 1, @b NVARCHAR(20) = N'x'")).toBe(true);
      expect(isSqlServerVariablePreambleStatement("-- leading comment\nDECLARE @id AS BIGINT = (SELECT MAX(id) FROM t)")).toBe(true);
      expect(isSqlServerVariablePreambleStatement("SET @so_num = '07SO2608280001'")).toBe(true);
      expect(isSqlServerVariablePreambleStatement("SET @count += 1")).toBe(true);
      expect(isSqlServerVariablePreambleStatement("SELECT @so_num = SO_NUM FROM esomaster WHERE ID = 1")).toBe(true);
      expect(isSqlServerVariablePreambleStatement("SELECT TOP (1) @a = col1, @b += col2 FROM dbo.items ORDER BY id DESC")).toBe(true);
    });

    it.each([
      "DECLARE @id bigint = NEXT VALUE FOR dbo.ids",
      "DECLARE @a int = 1, @id bigint = NEXT /* outer /* nested */ */ VALUE FOR dbo.ids",
      "SET @id = (nExT/**/VaLuE -- sequence\n FoR [dbo].[ids])",
      "SET @id += NEXT VALUE FOR dbo.ids",
      "SELECT @id = NEXT VALUE FOR dbo.ids",
      "SELECT @a = 1, @id = NEXT VALUE FOR dbo.ids",
    ])("序列赋值不产生结果集，也不能作为前置语句重放（%s）", (initializer) => {
      expect(isSqlServerVariablePreambleStatement(initializer)).toBe(false);
      expect(isSqlServerSilentBatchStatement(initializer)).toBe(true);
      expect(splitSqlServerBatchPreamble(`${initializer}; SELECT id FROM items WHERE id = @id`)).toBeUndefined();
    });

    it.each(["DECLARE @id int = 42", "SET @id = /* NEXT VALUE FOR dbo.ids */ 7", "DECLARE @id nvarchar(100) = N'it''s NEXT VALUE FOR dbo.ids; truly'", "SELECT @id = [NEXT VALUE FOR] FROM items", 'SELECT @id = "NEXT VALUE FOR" FROM items'])(
      "保留常量并忽略注释、字符串和标识符中的序列关键字（%s）",
      (initializer) => {
        expect(isSqlServerVariablePreambleStatement(initializer)).toBe(true);
        expect(splitSqlServerBatchPreamble(`${initializer}; SELECT id FROM items WHERE id = @id`)?.preamble).toBe(`${initializer};`);
      },
    );

    it("末尾注释不参与变量重放", () => {
      expect(splitSqlServerBatchPreamble("SET @id = 7 /* NEXT VALUE FOR dbo.ids */; SELECT @id AS id")).toMatchObject({ preamble: "SET @id = 7;", query: "SELECT @id AS id" });
    });

    it.each([
      "DECLARE @id int\nDISABLE TRIGGER dbo.audit ON dbo.items",
      "DECLARE @a int = 1, @id int = 2 /* 注释 */ ENABLE TRIGGER ALL ON dbo.items",
      "SET @id += 1\nDISABLE TRIGGER ALL ON DATABASE",
      "SELECT @id = id FROM dbo.items WHERE id = 1\nDISABLE TRIGGER ALL ON dbo.items",
      "SELECT @id = 1\nDISABLE TRIGGER dbo.audit, dbo.log ON dbo.items",
      "DECLARE @id int = 1 UNKNOWN COMMAND",
      "SET @id =",
      "SELECT @id = 1, @other =",
    ])("变量声明或赋值边界不明时禁用重放（%s）", (statement) => {
      expect(isSqlServerVariablePreambleStatement(statement)).toBe(false);
      expect(splitSqlServerBatchPreamble(`${statement}\nSELECT @id AS id`)).toBeUndefined();
    });

    it("无分号声明后的触发器操作不进入最终查询的重放来源", () => {
      const sql = "DECLARE @id int = 7\nDISABLE TRIGGER dbo.audit ON dbo.items\nSELECT @id AS id";
      const { aligned } = alignSqlServerBatchResultsToStatements([tabularResult()], sql);
      expect(aligned[0]?.statement.sql).toBe("SELECT @id AS id");
      expect(aligned[0]?.preamble).toBeUndefined();
    });

    it("保留跨行声明和赋值，忽略字符串、标识符和注释中的触发器语句", () => {
      const preamble = "DECLARE @a decimal(10, 2) = 1.5,\n@b nvarchar(max) = N'DISABLE TRIGGER';\nSET @a =\n  ABS(@a) + 1;\nSELECT @a = [DISABLE TRIGGER] FROM dbo.items;";
      expect(splitSqlServerBatchPreamble(`${preamble}\n/* DISABLE TRIGGER */ SELECT @a AS id`)?.preamble).toBe(preamble);
    });

    it("rejects result-returning SELECTs, cursors, table variables, session SETs, and DML", () => {
      expect(isSqlServerVariablePreambleStatement("SELECT * FROM esomaster WHERE SO_NUM = @so_num")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SELECT @so_num")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SELECT @so_num AS so_num")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SELECT @@VERSION")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SELECT a = 1 FROM dbo.items")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SELECT @id = 1 COMMIT")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SELECT @id = id FROM dbo.items ROLLBACK")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("DECLARE my_cur CURSOR FOR SELECT id FROM dbo.items")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("DECLARE @ids TABLE (id INT)")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("DECLARE @ids AS TABLE (id INT)")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SET NOCOUNT ON")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("SET @xml.modify('delete /root/node')")).toBe(false);
      expect(isSqlServerVariablePreambleStatement("UPDATE dbo.items SET qty = @qty")).toBe(false);
    });
  });

  describe("isSqlServerSilentBatchStatement", () => {
    it("identifies silent batch statements and honors SET NOCOUNT ON for plain DML", () => {
      expect(isSqlServerSilentBatchStatement("DECLARE @x INT = 1")).toBe(true);
      expect(isSqlServerSilentBatchStatement("SET NOCOUNT ON")).toBe(true);
      expect(isSqlServerSilentBatchStatement("USE SalesDB")).toBe(true);
      expect(isSqlServerSilentBatchStatement("SELECT @x = 1")).toBe(true);
      expect(isSqlServerSilentBatchStatement("SELECT * FROM dbo.items")).toBe(false);
      expect(isSqlServerSilentBatchStatement("PRINT 'hello'")).toBe(false);
      expect(isSqlServerSilentBatchStatement("UPDATE dbo.items SET x = 1", false)).toBe(false);
      expect(isSqlServerSilentBatchStatement("UPDATE dbo.items SET x = 1", true)).toBe(true);
      expect(isSqlServerSilentBatchStatement("UPDATE dbo.items SET x = 1 OUTPUT INSERTED.id", true)).toBe(false);
    });
  });

  describe("splitSqlServerGoBatches", () => {
    it("splits standalone GO lines while ignoring GO inside strings, comments, and identifiers", () => {
      const sql = ["DECLARE @x VARCHAR(20) = 'GO';", "-- GO", "/* nested /* GO */ comment */", "SELECT [GO] FROM dbo.t WHERE v = @x;", "GO", "SELECT 2;"].join("\n");
      const batches = splitSqlServerGoBatches(sql);
      expect(batches).toHaveLength(2);
      expect(batches[0]?.sql).toContain("DECLARE @x VARCHAR(20) = 'GO';");
      expect(batches[0]?.sql).toContain("SELECT [GO] FROM dbo.t WHERE v = @x;");
      expect(batches[1]?.sql).toBe("SELECT 2;");
    });
  });

  describe("splitSqlServerBatchPreamble & prependSqlServerBatchPreamble", () => {
    it("splits semicolon-delimited and newline-delimited DECLARE/SET + SELECT queries", () => {
      const withSemicolons = "DECLARE @so_num VARCHAR(50) = '07SO2608280001';\nSET @so_num = LTRIM(@so_num);\nSELECT * FROM esomaster WHERE SO_NUM = @so_num;";
      expect(splitSqlServerBatchPreamble(withSemicolons)).toMatchObject({
        preamble: "DECLARE @so_num VARCHAR(50) = '07SO2608280001';\nSET @so_num = LTRIM(@so_num);",
        query: "SELECT * FROM esomaster WHERE SO_NUM = @so_num",
      });

      const withoutSemicolons = "DECLARE @so_num VARCHAR(50) = '07SO2608280001'\nSELECT * FROM esomaster WHERE SO_NUM = @so_num";
      expect(splitSqlServerBatchPreamble(withoutSemicolons)).toMatchObject({
        preamble: "DECLARE @so_num VARCHAR(50) = '07SO2608280001';",
        query: "SELECT * FROM esomaster WHERE SO_NUM = @so_num",
      });
    });

    it("supports WITH CTE queries after a DECLARE preamble", () => {
      const sql = "DECLARE @so_num VARCHAR(50) = '07SO2608280001';\nWITH target AS (SELECT * FROM esomaster WHERE SO_NUM = @so_num)\nSELECT * FROM target;";
      expect(splitSqlServerBatchPreamble(sql)).toMatchObject({
        preamble: "DECLARE @so_num VARCHAR(50) = '07SO2608280001';",
        query: "WITH target AS (SELECT * FROM esomaster WHERE SO_NUM = @so_num)\nSELECT * FROM target",
      });
    });

    it("returns undefined for multi-SELECT batches, GO-separated scripts, plain SELECTs, or DML scripts", () => {
      expect(splitSqlServerBatchPreamble("SELECT * FROM esomaster")).toBeUndefined();
      expect(splitSqlServerBatchPreamble("DECLARE @x INT = 1;\nSELECT 1;\nSELECT 2;")).toBeUndefined();
      expect(splitSqlServerBatchPreamble("DECLARE @x INT = 1;\nGO\nSELECT * FROM t WHERE id = @x;")).toBeUndefined();
      expect(splitSqlServerBatchPreamble("DECLARE @x INT = 1;\nUPDATE t SET a = @x;\nSELECT * FROM t;")).toBeUndefined();
    });

    it("prepends preamble safely without duplicating an existing preamble", () => {
      const preamble = "DECLARE @so_num VARCHAR(50) = '07SO2608280001';";
      const combined = prependSqlServerBatchPreamble(preamble, "SELECT * FROM esomaster WHERE SO_NUM = @so_num");
      expect(combined).toBe("DECLARE @so_num VARCHAR(50) = '07SO2608280001';\nSELECT * FROM esomaster WHERE SO_NUM = @so_num");
      expect(prependSqlServerBatchPreamble(preamble, combined)).toBe(combined);
      expect(prependSqlServerBatchPreamble(undefined, "SELECT 1")).toBe("SELECT 1");
    });
  });

  describe("alignSqlServerBatchResultsToStatements", () => {
    it("aligns the issue #15986 multi-result DECLARE batch accurately with preamble on every SELECT", () => {
      const sql = [
        "DECLARE @so_num VARCHAR(50) = '07SO2608280001';",
        "",
        "SELECT * FROM esomaster WHERE SO_NUM = @so_num;",
        "SELECT * FROM esoitem WHERE SO_NUM = @so_num;",
        "SELECT * FROM einvoice WHERE LINK_SO_NUM = @so_num;",
        "SELECT * FROM einvoiceitem WHERE INVOICE_NUM = (SELECT INVOICE_NUM FROM einvoice WHERE LINK_SO_NUM = @so_num);",
      ].join("\n");
      const results = [tabularResult(["SO_NUM"]), tabularResult(["ITEM_ID"]), tabularResult(["INVOICE_NUM"]), tabularResult(["LINE_ID"])];

      const { aligned } = alignSqlServerBatchResultsToStatements(results, sql);
      expect(aligned.map((entry) => entry?.statement.sql)).toEqual([
        "SELECT * FROM esomaster WHERE SO_NUM = @so_num",
        "SELECT * FROM esoitem WHERE SO_NUM = @so_num",
        "SELECT * FROM einvoice WHERE LINK_SO_NUM = @so_num",
        "SELECT * FROM einvoiceitem WHERE INVOICE_NUM = (SELECT INVOICE_NUM FROM einvoice WHERE LINK_SO_NUM = @so_num)",
      ]);
      for (const entry of aligned) {
        expect(entry?.preamble).toBe("DECLARE @so_num VARCHAR(50) = '07SO2608280001';");
      }
    });

    it("tracks cumulative variable reassignments inside a batch and resets across GO boundaries", () => {
      const sql = [
        "DECLARE @id INT = 1;",
        "SELECT * FROM first_tbl WHERE id = @id;",
        "SET @id = 2;",
        "DECLARE @code VARCHAR(20);",
        "SELECT @code = code FROM first_tbl WHERE id = @id;",
        "SELECT * FROM second_tbl WHERE code = @code;",
        "GO",
        "DECLARE @other INT = 9;",
        "SELECT * FROM third_tbl WHERE id = @other;",
      ].join("\n");
      const results = [tabularResult(), tabularResult(), tabularResult()];

      const { aligned } = alignSqlServerBatchResultsToStatements(results, sql);
      expect(aligned[0]?.statement.sql).toBe("SELECT * FROM first_tbl WHERE id = @id");
      expect(aligned[0]?.preamble).toBe("DECLARE @id INT = 1;");
      expect(aligned[1]?.statement.sql).toBe("SELECT * FROM second_tbl WHERE code = @code");
      expect(aligned[1]?.preamble).toBe("DECLARE @id INT = 1;\nSET @id = 2;\nDECLARE @code VARCHAR(20);\nSELECT @code = code FROM first_tbl WHERE id = @id;");
      expect(aligned[2]?.statement.sql).toBe("SELECT * FROM third_tbl WHERE id = @other");
      expect(aligned[2]?.preamble).toBe("DECLARE @other INT = 9;");
    });

    it("序列赋值后不沿用旧值，GO 分隔的下一批次可以独立重放", () => {
      const sql = ["DECLARE @id int = 1;", "SELECT @id AS first_id;", "SELECT @id = NEXT VALUE FOR dbo.ids;", "SET @id += 1;", "SELECT @id AS second_id;", "GO", "DECLARE @id int = 3;", "SELECT @id AS third_id;"].join("\n");
      const { aligned } = alignSqlServerBatchResultsToStatements([tabularResult(), tabularResult(), tabularResult()], sql);
      expect(aligned.map((entry) => entry?.statement.sql)).toEqual(["SELECT @id AS first_id", "SELECT @id AS second_id", "SELECT @id AS third_id"]);
      expect(aligned.map((entry) => entry?.preamble)).toEqual(["DECLARE @id int = 1;", undefined, "DECLARE @id int = 3;"]);
    });

    it("keeps single-statement GO batches (such as USE db; GO) aligned with their status results", () => {
      const sql = "USE FooDB;\nGO\nUSE [BarDB];\nGO\nSELECT * FROM Users;\nGO\n";
      const results = [statusResult(0), statusResult(0), tabularResult(["id"])];

      const { aligned } = alignSqlServerBatchResultsToStatements(results, sql);
      expect(aligned.map((entry) => entry?.statement.sql)).toEqual(["USE FooDB", "USE [BarDB]", "SELECT * FROM Users"]);
      expect(aligned[2]?.preamble).toBeUndefined();
    });

    it("handles SET NOCOUNT ON and PRINT messages without shifting subsequent SELECT alignments", () => {
      const sql = ["SET NOCOUNT ON;", "DECLARE @x INT = 1;", "UPDATE dbo.audit SET seen = 1 WHERE id = @x;", "PRINT 'done';", "SELECT * FROM dbo.orders WHERE id = @x;"].join("\n");
      const results = [messageResult("done"), tabularResult(["id"])];

      const { aligned } = alignSqlServerBatchResultsToStatements(results, sql);
      expect(aligned[0]?.statement.sql).toBe("PRINT 'done'");
      expect(aligned[0]?.preamble).toBeUndefined();
      expect(aligned[1]?.statement.sql).toBe("SELECT * FROM dbo.orders WHERE id = @x");
      expect(aligned[1]?.preamble).toBe("DECLARE @x INT = 1;");
    });

    it("leaves ordinary non-DECLARE multi-SELECT batches without a preamble", () => {
      const sql = "SELECT * FROM users; SELECT * FROM orders;";
      const results = [tabularResult(["id"]), tabularResult(["id"])];

      const { aligned } = alignSqlServerBatchResultsToStatements(results, sql);
      expect(aligned.map((entry) => entry?.statement.sql)).toEqual(["SELECT * FROM users", "SELECT * FROM orders"]);
      expect(aligned.every((entry) => entry?.preamble === undefined)).toBe(true);
    });
  });
});
