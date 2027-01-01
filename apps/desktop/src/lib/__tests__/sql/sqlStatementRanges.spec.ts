import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executionCandidateForMode } from "@/lib/sql/sqlExecutionTarget";
import {
  buildExecutionCandidates,
  currentExecutableStatementRange,
  executableStatementRanges,
  fullSqlRange,
  hasMultipleExecutionTargets,
  splitSqlStatementRanges,
  sqlServerResultBatchRanges,
  isSqlServerSortableQuery,
  startsHashLineComment,
  statementRangeAtCursor,
  stripMysqlClientDisplayCommand,
  supportsExecutionTargetPicker,
} from "@/lib/sql/sqlStatementRanges";

function indexOf(sql: string, needle: string, occurrence = 1): number {
  let from = 0;
  let idx = -1;
  for (let i = 0; i < occurrence; i += 1) {
    idx = sql.indexOf(needle, from);
    if (idx === -1) return -1;
    from = idx + needle.length;
  }
  return idx;
}

function rangeSqlTexts(ranges: Array<{ sql: string }>): string[] {
  return ranges.map((range) => range.sql.trim());
}

function candidateKinds(candidates: Array<{ kind: string }>): string[] {
  return candidates.map((candidate) => candidate.kind);
}

function candidateLabels(candidates: Array<{ label: string }>): string[] {
  return candidates.map((candidate) => candidate.label);
}

function candidateSummaries(candidates: Array<{ kind: string; sql: string }>): string[] {
  return candidates.map((candidate) => `${candidate.kind}:${candidate.sql.trim()}`);
}

function trailingSpacePositionsAfter(sql: string, marker: string): number[] {
  const markerEnd = sql.indexOf(marker) + marker.length;
  const lineEnd = sql.indexOf("\n", markerEnd);
  const end = lineEnd === -1 ? sql.length : lineEnd;
  const positions: number[] = [];
  for (let p = markerEnd; p < end; p += 1) {
    if (sql[p] === " " || sql[p] === "\t") positions.push(p);
  }
  return positions;
}

// Reported repro: trailing spaces sit after `AS uu` (a NON-final line of the
// middle statement) with `WHERE id = 2` continuing on the next line. The cursor
// is inside the statement body, so the middle statement must be kept.
const screenshotSqlNoSemi = "SELECT * FROM `profiles`\nWHERE active = 1\nSELECT * FROM `users` AS uu   \nWHERE id = 2\nSELECT * FROM `orders`\nWHERE status = 'paid'";
const screenshotSqlWithSemi = "SELECT * FROM `profiles`;\nSELECT * FROM `users` AS uu   \nWHERE id = 2\nSELECT * FROM `orders`;";

const oraclePlSqlFixture = `DECLARE
  v_order_count NUMBER;
BEGIN
  SELECT COUNT(*) INTO v_order_count
  FROM "DBX_TEST"."ORDERS_10K";

  IF v_order_count = 0 THEN
    INSERT INTO "DBX_TEST"."STORES"
      ("ID", "STORE_CODE", "STORE_NAME", "CITY", "OPENED_AT")
    SELECT 10001, 'TEST_STORE_001', '测试门店', '上海', SYSDATE
    FROM DUAL
    WHERE NOT EXISTS (
      SELECT 1 FROM "DBX_TEST"."STORES" WHERE "ID" = 10001
    );

    INSERT INTO "DBX_TEST"."PRODUCTS"
      ("ID", "SKU", "PRODUCT_NAME", "CATEGORY", "PRICE")
    SELECT 10001, 'TEST_SKU_001', '测试商品', '测试分类', 99.90
    FROM DUAL
    WHERE NOT EXISTS (
      SELECT 1 FROM "DBX_TEST"."PRODUCTS" WHERE "ID" = 10001
    );

    INSERT INTO "DBX_TEST"."ORDERS_10K"
      ("ID", "ORDER_NO", "STORE_ID", "PRODUCT_ID", "CUSTOMER_NAME", "QUANTITY", "AMOUNT", "ORDER_STATUS", "CREATED_AT")
    SELECT 10001, 'TEST_ORDER_001', 10001, 10001, '测试客户', 2, 199.80, 'PAID', SYSDATE
    FROM DUAL
    WHERE NOT EXISTS (
      SELECT 1 FROM "DBX_TEST"."ORDERS_10K" WHERE "ORDER_NO" = 'TEST_ORDER_001'
    );

    COMMIT;
  END IF;
END;
/
SELECT 1;`;

const oracleIssue2405PlSql = `DECLARE
   PRE_TRD_DATE   INTEGER ;
BEGIN
   SELECT 1 + 2 INTO PRE_TRD_DATE FROM DUAL;
END;`;

const oracleConsecutiveNestedBlocks = `CREATE OR REPLACE PROCEDURE dbx_consecutive_blocks AS
BEGIN
  BEGIN
    NULL;
  END;
  BEGIN
    NULL;
  END;
  NULL;
END;`;

const gaussDbNestedProcedure = `CREATE OR REPLACE PROCEDURE public.dbx_issue_4318()
AS
BEGIN
  BEGIN
    NULL;
  END;
  NULL;
END;`;

// Mirrors the SP_ETL_LOG procedure from the 2026-09-01 ArgoDB session: PL/SQL-style
// body with semicolons inside INSERT statements plus a block comment header. The
// frontend splitter must keep the whole definition as ONE statement — otherwise
// "execute current statement" sends only the first fragment
// (`CREATE ... IS BEGIN INSERT INTO ...`) and the server returns 42000 + 1101.
const argoProcedureFixture = `CREATE OR REPLACE PROCEDURE SP_ETL_LOG
(
  II_DATDATE       IN INT, --数据日期
  IV_SCHEMA_NAME   IN STRING --模式名
)
/****************************************
@AUTHOR:xiangxu
#0.20150906-xiangxu-处理执行信息插入日志表
*****************************************/
IS
BEGIN
  INSERT INTO dws.ETL_LOG
  (
    DATA_DATE,
    SCHEMA_NAME
  )
  VALUES
  (
    II_DATDATE,
    IV_SCHEMA_NAME
  );
END;`;

const gaussDbDollarQuotedFunctionScript = `DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_md5_uuid;

CREATE OR REPLACE FUNCTION dbx_issue_4572_tmp_md5_uuid (v_str IN TEXT) RETURNS varchar(36) LANGUAGE PLPGSQL IMMUTABLE AS $function$
DECLARE
    str1 TEXT;
BEGIN
    str1 := md5(v_str);
    RETURN CAST(str1 AS varchar(36));
END$function$;

DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_missing;`;

const gaussDbIssue4573Script = `CREATE OR REPLACE PROCEDURE createIndex (
  dbName IN VARCHAR(32),
  tableName IN VARCHAR(64),
  indexInfo IN VARCHAR(64),
  indexColumns IN VARCHAR(128)
) AS
DECLARE STMT TEXT;

DECLARE flag int;

BEGIN
SELECT
  count(*) INTO flag
FROM
  PG_CATALOG.PG_INDEXES
WHERE
  schemaname = dbName
  AND TABLENAME = tableName
  AND INDEXNAME = indexInfo;

IF flag = 0 THEN STMT := 'CREATE INDEX ' || indexInfo || ' ON ' || dbName || '.' || tableName || '(' || indexColumns || ')';

EXECUTE STMT;

END IF;

END;

SELECT 1 AS after_procedure;
SELECT 2 AS final_statement;`;

const gaussDbMergeWithRecursiveUsing = `MERGE INTO TP_PIM_USER_RES a
USING (
  SELECT * FROM (
    WITH RECURSIVE src AS (
      SELECT userid, rptcode, appcde
      FROM sjbase.ta_sys_rpt_aduser
      WHERE appcde IN ('OSS', '1104')
    ),
    grp_oss AS (
      SELECT s.userid, r.grp_id FROM src s
      JOIN SJOSSRPT.TP_OSS_CORE_RPT r ON r.code = s.rptcode
      WHERE s.appcde = 'OSS'
      UNION ALL
      SELECT t.userid, p.grp_id FROM grp_oss t
      JOIN SJOSSRPT.TP_OSS_CORE_GRP c ON c.grp_id = t.grp_id
      JOIN SJOSSRPT.TP_OSS_CORE_GRP p ON p.grp_id = c.up_grpid
    )
    SELECT DISTINCT u.userid, 'RES_OSS_RPT' AS restyp_code, u.res_id, u.appcde
    FROM (
      SELECT s.userid, s.rptcode AS res_id, s.appcde FROM src s
      UNION
      SELECT g.userid, g.grp_id AS res_id, 'OSS' AS appcde FROM grp_oss g
    ) u
  ) t
) b
ON (a.user_id = b.userid AND a.restyp_code = b.restyp_code AND a.res_id = b.res_id AND a.appcde = b.appcde)
WHEN NOT MATCHED THEN
  INSERT (user_id, restyp_code, res_id, appcde)
  VALUES (b.userid, b.restyp_code, b.res_id, b.appcde);`;

// Issue #8979: a GaussDB/openGauss instance in Oracle (A) compatibility mode reached through a
// PostgreSQL/openGauss connection. The routine body is Oracle style and the definition is closed
// by a standalone `/` line, so splitting at the body semicolons sent a truncated procedure and the
// server answered `ERROR: subprogram body is not ended correctly at end of input`.
const postgresFamilyIssue8979ProcedureScript = `CREATE OR REPLACE PROCEDURE sync_yxdyurl_probe() AS
DECLARE
BEGIN
    update test_xm_20260913 set a = '23' where a = '1';
    COMMIT;
EXCEPTION
    WHEN OTHERS THEN
        ROLLBACK;
        RAISE;
END;
/
SELECT 1 AS after_procedure;`;

const postgresFamilyDollarQuotedFunctionScript = `CREATE OR REPLACE FUNCTION dbx_issue_8979_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql;
/
SELECT dbx_issue_8979_pg();`;

const xuguProgrammableObjectFixtures = [
  `CREATE OR REPLACE PROCEDURE dbx_xugu_procedure AS
  v_value INTEGER;
BEGIN
  v_value := 1;
END;`,
  `CREATE PROCEDURE dbx_xugu_procedure_without_replace AS
  v_value INTEGER;
BEGIN
  v_value := 1;
END;`,
  `CREATE OR REPLACE FUNCTION dbx_xugu_function RETURN INTEGER AS
BEGIN
  RETURN 1;
END;`,
  `CREATE FUNCTION dbx_xugu_function_without_replace RETURN INTEGER AS
BEGIN
  RETURN 1;
END;`,
  `CREATE OR REPLACE TRIGGER dbx_xugu_trigger
BEFORE INSERT ON dbx_xugu_events
FOR EACH ROW
BEGIN
  NULL;
END;`,
  `CREATE TRIGGER dbx_xugu_trigger_without_replace
BEFORE INSERT ON dbx_xugu_events
FOR EACH ROW
BEGIN
  NULL;
END;`,
  `CREATE OR REPLACE PACKAGE BODY dbx_xugu_package AS
  PROCEDURE ping AS
  BEGIN
    NULL;
  END ping;
END dbx_xugu_package;`,
  `CREATE PACKAGE BODY dbx_xugu_package_without_replace AS
  PROCEDURE ping AS
  BEGIN
    NULL;
  END ping;
END dbx_xugu_package_without_replace;`,
  `CREATE OR REPLACE FORCE PACKAGE BODY dbx_xugu_force_package AS
  PROCEDURE ping AS
  BEGIN
    NULL;
  END ping;
END dbx_xugu_force_package;`,
  `CREATE OR REPLACE NOFORCE PACKAGE BODY dbx_xugu_noforce_package AS
  PROCEDURE ping AS
  BEGIN
    NULL;
  END ping;
END dbx_xugu_noforce_package;`,
  `CREATE OR REPLACE TYPE BODY dbx_xugu_type AS
  MEMBER PROCEDURE ping IS
  BEGIN
    NULL;
  END;
END;`,
  `CREATE TYPE BODY dbx_xugu_type_without_replace AS
  MEMBER PROCEDURE ping IS
  BEGIN
    NULL;
  END;
END;`,
];

const mysqlRoutineFixture = `CREATE PROCEDURE p()
BEGIN
  SELECT 1;
  IF 1 = 1 THEN
    SELECT 'ok';
  END IF;
END;
SELECT 2;`;

const mysqlRoutineWithLoopsFixture = `CREATE PROCEDURE p_loop()
BEGIN
  WHILE 1 = 0 DO
    SELECT 'while; still body';
  END WHILE;
  REPEAT
    SELECT 'repeat; still body';
  UNTIL 1 = 1 END REPEAT;
END;
SELECT 2;`;

const mysqlRoutineWithCaseExpressionFixture = `CREATE PROCEDURE p_case()
BEGIN
  INSERT INTO audit_log (status_text)
  SELECT CASE
    WHEN active = 1 THEN 'active'
    ELSE 'inactive'
  END;

  CASE
    WHEN active = 1 THEN SET @status_code = 1;
    ELSE SET @status_code = 0;
  END CASE;

  DELETE FROM stale_rows
  WHERE expires_at < NOW();
END;
SELECT 2;`;

const mysqlRoutineWithNestedCaseBlockFixture = `CREATE PROCEDURE p_nested_case()
BEGIN
  CASE
    WHEN active = 1 THEN
      BEGIN
        SET @status_code = 1;
      END;
    ELSE SET @status_code = 0;
  END CASE;

  DELETE FROM stale_rows
  WHERE expires_at < NOW();
END;
SELECT 2;`;

const mysqlRoutineWithConsecutiveBlocksFixture = `CREATE PROCEDURE p_consecutive_blocks()
BEGIN
  BEGIN
    SELECT 1;
  END;
  BEGIN
    SELECT 2;
  END;
  SELECT 3;
END;
SELECT 4;`;

const mysqlDelimitedRoutineFixture = `DELIMITER //
CREATE PROCEDURE sp_insert_random_users(IN p_count INT)
BEGIN
  DECLARE i INT DEFAULT 0;
  DECLARE v_name VARCHAR(32);

  WHILE i < p_count DO
    SET v_name = CONCAT('user_', i);
    INSERT INTO t_user (username) VALUES (v_name);
    SET i = i + 1;
  END WHILE;
END //
DELIMITER ;

CALL sp_insert_random_users(100);`;

const sapHanaDoBlockFixture = `DO
BEGIN
  SELECT 1 AS "Result" FROM DUMMY;
END;
SELECT 2 FROM DUMMY;`;

const sapHanaDoBlockWithConsecutiveBlocksFixture = `DO
BEGIN
  BEGIN
    SELECT 1 AS "First" FROM DUMMY;
  END;
  BEGIN
    SELECT 2 AS "Second" FROM DUMMY;
  END;
END;
SELECT 3 FROM DUMMY;`;

describe("stripMysqlClientDisplayCommand", () => {
  it("removes a trailing MySQL CLI vertical-output command", () => {
    expect(stripMysqlClientDisplayCommand("SHOW CREATE FUNCTION fun_grade \\G")).toBe("SHOW CREATE FUNCTION fun_grade");
    expect(stripMysqlClientDisplayCommand("SHOW CREATE FUNCTION fun_grade \\G;")).toBe("SHOW CREATE FUNCTION fun_grade;");
    expect(stripMysqlClientDisplayCommand("SELECT 1\\G\n")).toBe("SELECT 1\n");
  });

  it("removes the lowercase terminator and a command following the semicolon", () => {
    expect(stripMysqlClientDisplayCommand("SHOW STATUS \\g")).toBe("SHOW STATUS");
    expect(stripMysqlClientDisplayCommand("SELECT 1; \\G")).toBe("SELECT 1;");
  });

  it("does not rewrite ordinary SQL or a command inside a line comment", () => {
    expect(stripMysqlClientDisplayCommand("SELECT '\\G'")).toBe("SELECT '\\G'");
    expect(stripMysqlClientDisplayCommand("SELECT 1 -- keep \\G")).toBe("SELECT 1 -- keep \\G");
    expect(stripMysqlClientDisplayCommand("SELECT 1 # keep \\G")).toBe("SELECT 1 # keep \\G");
  });
});

describe("splitSqlStatementRanges", () => {
  it("does not rescan the remaining script for an absent line ending: %j", () => {
    for (const { databaseType, lineEnding } of [
      { databaseType: "postgres" as const, lineEnding: "\n" },
      { databaseType: "postgres" as const, lineEnding: "\r" },
      { databaseType: "sqlserver" as const, lineEnding: "\n" },
      { databaseType: "sqlserver" as const, lineEnding: "\r" },
      { databaseType: "mysql" as const, lineEnding: "\n" },
      { databaseType: "mysql" as const, lineEnding: "\r" },
    ]) {
      const statements = Array.from({ length: 500 }, (_, index) => `${databaseType === "mysql" ? "/* trace */ " : ""}SELECT ${index};`);
      const sql = statements.join(lineEnding);
      const originalIndexOf = String.prototype.indexOf;
      let absentLineEndingSearches = 0;
      const indexOfSpy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, searchString: string, position?: number) {
        const found = originalIndexOf.call(this, searchString, position);
        if (String(this) === sql && (searchString === "\r" || searchString === "\n") && found === -1) absentLineEndingSearches += 1;
        return found;
      });
      let ranges: ReturnType<typeof splitSqlStatementRanges>;
      try {
        ranges = splitSqlStatementRanges(sql, databaseType);
      } finally {
        indexOfSpy.mockRestore();
      }

      expect(absentLineEndingSearches).toBeLessThanOrEqual(1);
      expect(ranges.map((range) => range.sql)).toEqual(statements.map((statement) => statement.slice(0, -1)));
      for (const range of ranges) expect(sql.slice(range.from, range.to)).toBe(range.sql);
    }
  });

  it("preserves standalone slash, GO, and DELIMITER lines with %j", () => {
    for (const lineEnding of ["\n", "\r", "\r\n"]) {
      const slashSql = ["SELECT '/ literal';", "\t /  ", "SELECT 2;"].join(lineEnding);
      expect(rangeSqlTexts(splitSqlStatementRanges(slashSql, "postgres"))).toEqual(["SELECT '/ literal'", "SELECT 2"]);
      expect(rangeSqlTexts(splitSqlStatementRanges(slashSql, "oracle"))).toEqual(["SELECT '/ literal'", "SELECT 2"]);
      expect(rangeSqlTexts(splitSqlStatementRanges(["SELECT 1", "  GO  ", "SELECT 2"].join(lineEnding), "sqlserver"))).toEqual(["SELECT 1", "SELECT 2"]);
      expect(rangeSqlTexts(splitSqlStatementRanges(["DELIMITER //", "SELECT ';'//", "DELIMITER ;", "SELECT 2;"].join(lineEnding), "mysql"))).toEqual(["SELECT ';'", "SELECT 2"]);
    }
  });

  it("preserves mixed line endings and a final delimiter without a newline", () => {
    const sql = "SELECT 1;\r\n /\rSELECT 2;\n\t/\r\nSELECT 3;\r/";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "postgres"))).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
  });

  it("splits multiple top-level statements", () => {
    const sql = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
  });

  // Issue #7832 shape: MySQL GROUP BY over a LEFT JOIN with an aggregated
  // derived table, COUNT(DISTINCT IF(...)) in the projection, and inline
  // `-- 中文` line comments. The splitter must keep it a single statement and
  // cursor-statement extraction must always include the trailing GROUP BY, so
  // the executed SQL keeps the query's row cardinality.
  it("keeps a commented MySQL GROUP BY query as one statement including the GROUP BY (issue #7832)", () => {
    const sql = [
      "SELECT",
      "  base.brand_name",
      " ,base.stall_id",
      " ,base.floor",
      " ,COUNT(1) total_invite -- 邀约数量",
      " ,SUM(IFNULL(base.ver_status, 0)) sign_num -- 签到数量",
      " ,SUM(IFNULL(dr.draw_count, 0)) draw_num -- 抽奖次数",
      " ,SUM(IFNULL(dr.draw_user_num, 0)) draw_user_num -- 抽奖人数",
      " ,COUNT(distinct IF(base.ver_status = 1, base.mobile, null)) sign_and_draw_user_num",
      "FROM v_form_data_1786326962 base",
      "LEFT JOIN (",
      "  SELECT id, SUM(IFNULL(hx_status, 0)) draw_count, COUNT(distinct IF(hx_status = 1, mobile, null)) draw_user_num",
      "  FROM v_form_data_1786326962_coupon",
      "  GROUP BY id",
      ") dr ON base.id = dr.id",
      "GROUP BY base.brand_name, base.stall_id, base.floor",
    ].join("\n");
    const ranges = splitSqlStatementRanges(sql, "mysql");
    expect(rangeSqlTexts(ranges)).toEqual([sql.trim()]);
    for (const position of [0, indexOf(sql, "total_invite"), indexOf(sql, "sign_and_draw_user_num"), sql.indexOf("GROUP BY") + 5, sql.length - 1]) {
      const range = statementRangeAtCursor(sql, position, "mysql");
      expect(range?.sql).toContain("GROUP BY base.brand_name, base.stall_id, base.floor");
    }
  });

  it("keeps a trailing statement without a semicolon", () => {
    const sql = "SELECT 1;\nSELECT 2";
    const ranges = splitSqlStatementRanges(sql);
    expect(rangeSqlTexts(ranges)).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("ignores semicolons inside single-quoted strings", () => {
    const sql = "INSERT INTO t VALUES ('a;b;c');\nSELECT 1";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["INSERT INTO t VALUES ('a;b;c')", "SELECT 1"]);
  });

  it("handles doubled single quotes as escaped quotes", () => {
    const sql = "SELECT 'it''s; ok';\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT 'it''s; ok'", "SELECT 2"]);
  });

  it("treats backslash as a literal inside single quotes for standard SQL (issue #8189)", () => {
    // ESCAPE '\' is a complete one-char string in standard SQL; the closing quote must not be
    // swallowed, so the following statement keeps its own range (and thus its run button).
    const sql = "SELECT * FROM MAXRELATIONSHIP m WHERE m.PARENT LIKE 'A\\_%' ESCAPE '\\';\nSELECT * FROM USER;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "postgres"))).toEqual(["SELECT * FROM MAXRELATIONSHIP m WHERE m.PARENT LIKE 'A\\_%' ESCAPE '\\'", "SELECT * FROM USER"]);
    // No databaseType (generic) must behave the same as a standard-SQL dialect.
    expect(rangeSqlTexts(splitSqlStatementRanges(sql)).length).toBe(2);
  });

  it("keeps DuckDB Windows path literals separate from following statements", () => {
    const sql = "SET VARIABLE path = 'C:\\path\\';\nSET VARIABLE next = 'value';\nSELECT 1;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "duckdb"))).toEqual(["SET VARIABLE path = 'C:\\path\\'", "SET VARIABLE next = 'value'", "SELECT 1"]);
  });

  it("keeps DuckDB escape string literals separate from following statements", () => {
    const sql = "SELECT E'it\\'';\nSELECT 1;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "duckdb"))).toEqual(["SELECT E'it\\''", "SELECT 1"]);
  });

  it("keeps backslash-escaped quotes as one string for MySQL (no regression)", () => {
    const sql = "SELECT 'a\\'b; still string';\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual(["SELECT 'a\\'b; still string'", "SELECT 2"]);
  });

  it("ignores semicolons inside double-quoted identifiers", () => {
    const sql = 'SELECT "a;b";\nSELECT 2';
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(['SELECT "a;b"', "SELECT 2"]);
  });

  it("ignores semicolons inside backtick identifiers (MySQL)", () => {
    const sql = "SELECT `a;b`;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT `a;b`", "SELECT 2"]);
  });

  it("ignores semicolons inside bracket identifiers (SQL Server)", () => {
    const sql = "SELECT [a;b];\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT [a;b]", "SELECT 2"]);
  });

  it("ignores semicolons in line comments", () => {
    const sql = "SELECT 1 -- a; b\n;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("ignores semicolons in hash line comments", () => {
    const sql = "SELECT 1 # a; b\n;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("preserves hash characters in Oracle identifiers", () => {
    const sql = "select a.FILE_ID,a.BLOCK_ID,a.BLOCKS,b.NAME from dba_extents a,v$datafile b where a.FILE_ID=b.FILE#";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "oracle"))).toEqual([sql]);
  });

  it("preserves hash characters in Oracle-family identifiers", () => {
    const sql = "select 1 from dba_extents where FILE_ID = b.FILE#";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "dameng"))).toEqual([sql]);
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "oceanbase-oracle"))).toEqual([sql]);
  });

  it("keeps hash line comments scoped to MySQL", () => {
    const sql = "SELECT 1 # comment;\n;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("treats hash comments as line comments on generic JDBC and Hive connections", () => {
    const sql = "SELECT 1 # comment;\n;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "jdbc"))).toEqual(["SELECT 1", "SELECT 2"]);
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "hive"))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("keeps SQL Server temporary table names instead of treating them as hash comments", () => {
    const sql = "DROP TABLE IF EXISTS #Temp;\nSELECT * FROM ##GlobalTemp;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlserver"))).toEqual(["DROP TABLE IF EXISTS #Temp", "SELECT * FROM ##GlobalTemp"]);
  });

  it("keeps MyBatis placeholders instead of treating them as hash comments", () => {
    const sql = "SELECT * FROM yd_org_decla_detail WHERE clr_ym = #{ym};\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "kingbase"))).toEqual(["SELECT * FROM yd_org_decla_detail WHERE clr_ym = #{ym}", "SELECT 2"]);
  });

  it("keeps dotted MyBatis placeholders instead of treating them as hash comments", () => {
    const sql = "SELECT * FROM users WHERE id = #{params.user.id};\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual(["SELECT * FROM users WHERE id = #{params.user.id}", "SELECT 2"]);
  });

  it("treats malformed or disabled MyBatis prefixes as hash comments", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("SELECT 1; #{1ym};\nSELECT 2", "kingbase"))).toEqual(["SELECT 1", "SELECT 2"]);
    expect(rangeSqlTexts(splitSqlStatementRanges("SELECT 1; #{ym};\nSELECT 2", "kingbase", { enabledSyntaxes: ["shell"] }))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("ignores semicolons in block comments", () => {
    const sql = "SELECT /* a; b */ 1;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT /* a; b */ 1", "SELECT 2"]);
  });

  it("keeps %s legacy block comments flat", () => {
    for (const databaseType of ["saphana", "exasol", "access", "informix", "gbase8s", "sundb", "xugu", "iotdb", "iris"] as const) {
      const sql = ["/* outer", "/* inner */", "-- region visible", "SELECT 1;", "-- endregion", "SELECT 2;"].join("\n");
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual(["SELECT 1", "SELECT 2"]);
    }
  });

  it("keeps InfluxDB 3 nested comments out of execution ranges", () => {
    const sql = ["/* outer", "/* inner */", "-- region hidden", "SELECT 1;", "*/", "SELECT 2;"].join("\n");
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "influxdb3"))).toEqual(["SELECT 2"]);
  });

  it("handles Postgres dollar quoting", () => {
    const sql = "SELECT $$ a; b $$;\nSELECT 2";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql))).toEqual(["SELECT $$ a; b $$", "SELECT 2"]);
  });

  it("skips MySQL delimiter commands and empty custom delimiter statements", () => {
    const sql = "select COUNT(1) FROM your_table;\ndelimiter ;;\nselect COUNT(1) FROM your_table;\n\n;;\ndelimiter ;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual(["select COUNT(1) FROM your_table", "select COUNT(1) FROM your_table;"]);
  });

  it("accepts a MySQL delimiter reset without whitespace", () => {
    const sql = "DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; END //\nDELIMITER;\nCALL p();";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual(["CREATE PROCEDURE p() BEGIN SELECT 1; END", "CALL p()"]);
  });

  it("keeps MySQL routine blocks together without delimiter commands", () => {
    const ranges = splitSqlStatementRanges(mysqlRoutineFixture, "mysql");
    expect(rangeSqlTexts(ranges)).toEqual([mysqlRoutineFixture.slice(0, mysqlRoutineFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim(), "SELECT 2"]);
    expect(ranges[0].sql).toContain("SELECT 1;");
    expect(ranges[0].sql).toContain("END IF;");
    expect(ranges[0].sql).not.toMatch(/END;$/);
  });

  it("closes nested MySQL CASE and BEGIN blocks in their opening order", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(mysqlRoutineWithNestedCaseBlockFixture, "mysql"))).toEqual([mysqlRoutineWithNestedCaseBlockFixture.slice(0, mysqlRoutineWithNestedCaseBlockFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim(), "SELECT 2"]);
  });

  it("keeps consecutive nested MySQL blocks inside their procedure", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(mysqlRoutineWithConsecutiveBlocksFixture, "mysql"))).toEqual([mysqlRoutineWithConsecutiveBlocksFixture.slice(0, mysqlRoutineWithConsecutiveBlocksFixture.indexOf("\nSELECT 4;")).replace(/;$/, "").trim(), "SELECT 4"]);
  });

  it("does not merge regular MySQL transaction statements as routine blocks", () => {
    const sql = "BEGIN; INSERT INTO t VALUES (1); COMMIT;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual(["BEGIN", "INSERT INTO t VALUES (1)", "COMMIT"]);
  });

  it("treats SQL Server GO lines as batch delimiters", () => {
    const sql = "SELECT 1\nGO\nSELECT 2;\n  GO 2\nSELECT 3";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlserver"))).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
  });

  it("does not treat GO inside strings or comments as a SQL Server batch delimiter", () => {
    const sql = "SELECT 'GO'\n-- GO\nSELECT 2\nGO\nSELECT 3";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlserver"))).toEqual(["SELECT 'GO'\n-- GO\nSELECT 2", "SELECT 3"]);
  });

  it("keeps the predicate after a line comment inside a SQL Server OPENQUERY string", () => {
    const query = "SELECT * FROM OPENQUERY(remote_db,\n'SELECT id FROM charges\nWHERE status <> 9 --9为撤销\nAND paid = 1')";
    const sql = `${query} --已收费`;
    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([query]);
    expect(currentExecutableStatementRange(sql, sql.indexOf("paid"), "sqlserver")?.sql).toBe(query);
  });

  it("preserves the SQL Server procedure documentation header in execution ranges", () => {
    const procedure = `-- =============================================================
-- 存储过程名 : usp_GetUserById
-- 功能描述   : 根据用户ID查询单个用户信息
-- 参数说明   : @UserId  INT  用户唯一标识
-- 返回值     : 结果集(UserId, UserName, Email, CreatedAt)
-- 作者       : 张三
-- 创建日期   : 2026-11-10
-- 修改记录   : 2026-11-10  张三  初始创建
-- 备注       : 无
-- =============================================================
CREATE PROCEDURE usp_GetUserById
    @UserId INT
AS
BEGIN
    SET NOCOUNT ON;

    -- 查询用户信息
    SELECT UserId, UserName, Email, CreatedAt
    FROM dbo.Users
    WHERE UserId = @UserId;
END`;
    const sql = `SELECT 0;\nGO\n\n${procedure}\nGO\nSELECT 2;`;
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlserver"))).toEqual(["SELECT 0", procedure, "SELECT 2"]);
    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual(["SELECT 0", procedure, "SELECT 2"]);
    for (const marker of ["CREATE PROCEDURE", "SET NOCOUNT", "WHERE UserId"]) {
      const cursor = sql.indexOf(marker);
      expect(currentExecutableStatementRange(sql, cursor, "sqlserver")?.sql).toBe(procedure);
      expect(buildExecutionCandidates(sql, cursor, "sqlserver")[0]?.sql).toBe(procedure);
    }
  });

  it("keeps header comments and internal semicolons in a SQL Server %s batch", () => {
    for (const operation of ["CREATE PROCEDURE", "ALTER PROC", "CREATE OR ALTER PROCEDURE"]) {
      for (const header of ["-- 作者 : 张三", "/* 根据用户ID查询\nGO\n保留完整注释 */", "/* 说明 /* 内部说明 */\nGO\n保留完整注释 */"]) {
        const procedure = `${header}\n${operation} dbo.p AS\nBEGIN\n    SELECT 1;\n    SELECT 2;\nEND;`;
        expect(rangeSqlTexts(executableStatementRanges(`${procedure}\nGO\nSELECT 3;`, "sqlserver"))).toEqual([procedure, "SELECT 3"]);
      }
    }
  });

  it("keeps SQL Server nested comment-only batches non-executable", () => {
    const sql = "/* 说明 /* CREATE PROCEDURE fake AS SELECT 0; */\nGO\n仍是注释 */\nGO\n-- 普通查询说明\nSELECT 1;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlserver"))).toEqual(["SELECT 1"]);
  });

  it("keeps Oracle PL/SQL blocks together and treats slash lines as delimiters", () => {
    const ranges = splitSqlStatementRanges(oraclePlSqlFixture, "oracle");
    expect(rangeSqlTexts(ranges)).toEqual([oraclePlSqlFixture.slice(0, oraclePlSqlFixture.indexOf("\n/")), "SELECT 1"]);
    expect(ranges[0].sql).toContain("v_order_count NUMBER;");
    expect(ranges[0].sql).toContain("END;");
    expect(ranges[0].sql).not.toContain("\n/");
  });

  it.each(["", "\n/"])("keeps compound Oracle trigger timing sections inside the outer END (delimiter %j)", (delimiter) => {
    const trigger = `CREATE OR REPLACE EDITIONABLE TRIGGER "APP"."TR_COUNT"
FOR INSERT OR UPDATE ON "APP"."ORDERS"
COMPOUND /* timing sections */ TRIGGER
  order_count PLS_INTEGER := 0;
  PROCEDURE increment_count IS
  BEGIN
    order_count := order_count + 1;
  END increment_count;

  BEFORE EACH ROW IS
  BEGIN
    IF INSERTING THEN
      increment_count;
    END IF;
  END BEFORE EACH ROW;

  AFTER STATEMENT IS
  BEGIN
    NULL;
  END AFTER STATEMENT;
END "TR_COUNT";`;
    const sql = `${trigger}${delimiter}\nALTER TRIGGER "APP"."TR_COUNT" ENABLE;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "oracle"))).toEqual([trigger, 'ALTER TRIGGER "APP"."TR_COUNT" ENABLE']);
    expect(rangeSqlTexts(executableStatementRanges(sql, "oracle"))).toEqual([trigger, 'ALTER TRIGGER "APP"."TR_COUNT" ENABLE']);
    expect(statementRangeAtCursor(sql, sql.indexOf("NULL;"), "oracle")?.sql).toBe(trigger);
  });

  it("keeps issue #2405 Oracle PL/SQL block together without a slash delimiter", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(oracleIssue2405PlSql, "oracle"))).toEqual([oracleIssue2405PlSql]);
  });

  it("keeps Oracle anonymous blocks with local PROCEDURE/FUNCTION declarations together (#9634)", () => {
    const cases = [
      "DECLARE\nPROCEDURE local_proc IS\nBEGIN\n  NULL;\nEND;\n\nBEGIN\nlocal_proc;\nEND;",
      "DECLARE\n  v NUMBER;\n  PROCEDURE p1 IS BEGIN NULL; END;\n  FUNCTION f1 RETURN NUMBER IS BEGIN RETURN 1; END f1;\nBEGIN\n  p1;\n  v := f1;\nEND;",
      "DECLARE\n  PROCEDURE fwd(x NUMBER);\n  PROCEDURE fwd(x NUMBER) IS BEGIN NULL; END;\nBEGIN\n  fwd(1);\nEND;",
      "DECLARE\n  PROCEDURE outer_p IS\n    PROCEDURE inner_p IS BEGIN NULL; END;\n  BEGIN\n    inner_p;\n  END;\nBEGIN\n  outer_p;\nEND;",
    ];
    for (const sql of cases) {
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, "oracle"))).toEqual([sql]);
    }
    expect(rangeSqlTexts(splitSqlStatementRanges(`${cases[0]}\nSELECT 1 FROM dual;`, "oracle"))).toEqual([cases[0], "SELECT 1 FROM dual"]);
  });

  it("keeps Dameng WITH FUNCTION declaration and its main query together (#11275)", () => {
    const sql = `WITH FUNCTION f RETURN NUMBER IS
    v_start TIMESTAMP := SYSTIMESTAMP;
    v_delay_seconds NUMBER := MOD(TO_NUMBER(TO_CHAR(SYSDATE, 'SSSSS')), 10) + 1;
BEGIN
    WHILE (SYSTIMESTAMP - v_start) < (v_delay_seconds * INTERVAL '1' SECOND) LOOP
        NULL;
    END LOOP;
    RETURN 1;
END;
SELECT f FROM dual;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "dameng"))).toEqual([sql]);
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "oracle"))).toEqual([sql]);
    expect(rangeSqlTexts(splitSqlStatementRanges(`${sql}\nSELECT 2 FROM dual;`, "dameng"))).toEqual([sql, "SELECT 2 FROM dual"]);
    // The statement after the WITH query keeps splitting at its own terminator.
    expect(rangeSqlTexts(splitSqlStatementRanges(`${sql}\nSELECT 2 FROM dual;`, "oracle"))).toEqual([sql, "SELECT 2 FROM dual"]);
    // A plain CTE without PL/SQL declarations is ordinary SQL: the trailing `;` stays a delimiter.
    expect(rangeSqlTexts(splitSqlStatementRanges("WITH t AS (SELECT 1 FROM dual) SELECT * FROM t;", "dameng"))).toEqual(["WITH t AS (SELECT 1 FROM dual) SELECT * FROM t"]);
    // Cursor anywhere inside the declaration section targets the whole statement.
    const range = statementRangeAtCursor(sql, sql.indexOf("SYSTIMESTAMP;"), "dameng");
    expect(range?.sql).toBe(sql);
  });

  it("keeps multiple WITH FUNCTION declarations in one statement until the main query (#11275)", () => {
    const sql = `WITH FUNCTION f1 RETURN NUMBER IS
BEGIN
  RETURN 1;
END;
FUNCTION f2 RETURN NUMBER IS
  v NUMBER := 0;
BEGIN
  v := 2;
  RETURN v;
END;
SELECT f1 + f2 FROM dual;`;
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "dameng"))).toEqual([sql]);
    expect(rangeSqlTexts(splitSqlStatementRanges(`${sql}\nSELECT 3 FROM dual;`, "dameng"))).toEqual([sql, "SELECT 3 FROM dual"]);
  });

  it("keeps ArgoDB PL/SQL procedure bodies together (frontend splitter, mirrors backend argo_split tests)", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(argoProcedureFixture, "argo"))).toEqual([argoProcedureFixture]);
    expect(hasMultipleExecutionTargets(argoProcedureFixture, "argo")).toBe(false);
    expect(rangeSqlTexts(executableStatementRanges(argoProcedureFixture, "argo"))).toEqual([argoProcedureFixture]);
    expect(rangeSqlTexts(splitSqlStatementRanges(argoProcedureFixture, "transwarp"))).toEqual([argoProcedureFixture]);
    expect(rangeSqlTexts(splitSqlStatementRanges(argoProcedureFixture, "jdbc"))).toEqual([argoProcedureFixture]);
    expect(rangeSqlTexts(splitSqlStatementRanges(argoProcedureFixture, "hive"))).toEqual([argoProcedureFixture]);
  });

  it("keeps procedure bodies together on JDBC and Hive connections (#12321)", () => {
    const procedure = `CREATE OR REPLACE PROCEDURE pro_cbs_check_his(is_date IN VARCHAR(8))
IS
BEGIN
    DELETE FROM transwarp.tmp_cbs_t00_corp_cust_his
    WHERE data_date = is_date;

    INSERT INTO transwarp.tmp_cbs_t00_corp_cust_his
    SELECT * FROM transwarp.cbs_t00_corp_cust_his
    WHERE data_date = is_date;

    COMMIT;
END;`;

    for (const dbType of ["jdbc", "hive", "argo", "transwarp"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(procedure, dbType))).toEqual([procedure]);
      expect(hasMultipleExecutionTargets(procedure, dbType)).toBe(false);
      expect(rangeSqlTexts(executableStatementRanges(procedure, dbType))).toEqual([procedure]);
    }

    const procedureWithAs = `CREATE OR REPLACE PROCEDURE pro_cbs_check_his(is_date IN VARCHAR(8))
AS
BEGIN
    DELETE FROM transwarp.tmp_cbs_t00_corp_cust_his
    WHERE data_date = is_date;

    COMMIT;
END;`;

    for (const dbType of ["jdbc", "hive", "argo", "transwarp"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(procedureWithAs, dbType))).toEqual([procedureWithAs]);
      expect(hasMultipleExecutionTargets(procedureWithAs, dbType)).toBe(false);
      expect(rangeSqlTexts(executableStatementRanges(procedureWithAs, dbType))).toEqual([procedureWithAs]);
    }
  });

  it("splits vanilla Hive string-bodied functions at semicolons on JDBC and Hive connections", () => {
    const sqlBasic = `CREATE FUNCTION my_udf AS 'com.example.Mask';
SELECT mask_fn(x) FROM t;`;

    const sqlIfNotExists = `CREATE FUNCTION IF NOT EXISTS my_udf AS 'com.example.Mask';
SELECT mask_fn(x) FROM t;`;

    const sqlTemporary = `CREATE TEMPORARY FUNCTION my_udf AS 'com.example.Mask';
SELECT mask_fn(x) FROM t;`;

    for (const dbType of ["jdbc", "hive"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(sqlBasic, dbType))).toEqual(["CREATE FUNCTION my_udf AS 'com.example.Mask'", "SELECT mask_fn(x) FROM t"]);
      expect(rangeSqlTexts(splitSqlStatementRanges(sqlIfNotExists, dbType))).toEqual(["CREATE FUNCTION IF NOT EXISTS my_udf AS 'com.example.Mask'", "SELECT mask_fn(x) FROM t"]);
      expect(rangeSqlTexts(splitSqlStatementRanges(sqlTemporary, dbType))).toEqual(["CREATE TEMPORARY FUNCTION my_udf AS 'com.example.Mask'", "SELECT mask_fn(x) FROM t"]);
    }
  });

  it("statement at cursor inside an ArgoDB procedure body returns the whole definition", () => {
    const range = statementRangeAtCursor(argoProcedureFixture, indexOf(argoProcedureFixture, "ETL_LOG", 2), "argo");
    expect(range?.sql.trim()).toBe(argoProcedureFixture.trim());
  });

  it("keeps consecutive nested Oracle blocks inside their procedure", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(`${oracleConsecutiveNestedBlocks}\nSELECT 1;`, "oracle"))).toEqual([oracleConsecutiveNestedBlocks, "SELECT 1"]);
  });

  it.each(["oracle", "dameng"] as const)("keeps a %s stored procedure together when it declares a local subprogram", (databaseType) => {
    const procedure = `CREATE OR REPLACE PROCEDURE outer_p AS
  PROCEDURE inner_p IS
  BEGIN
    NULL;
  END inner_p;
BEGIN
  inner_p;
END outer_p;`;
    const sql = `SELECT 1 FROM dual;\n${procedure}\nSELECT 2 FROM dual;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual(["SELECT 1 FROM dual", procedure, "SELECT 2 FROM dual"]);
  });

  it("treats %s after a semicolon as a new Oracle scope", () => {
    for (const [_starter, scope] of [
      ["BEGIN", "BEGIN\n    NULL;\n  END;"],
      ["IF", "IF 1 = 1 THEN\n    NULL;\n  END IF;"],
      ["LOOP", "LOOP\n    EXIT;\n  END LOOP;"],
      ["CASE", "CASE WHEN 1 = 1 THEN\n    NULL;\n  END CASE;"],
    ]) {
      const procedure = `CREATE OR REPLACE PROCEDURE dbx_delimited_scope AS
BEGIN
  BEGIN
    NULL;
  END;
  ${scope}
  NULL;
END;`;

      expect(rangeSqlTexts(splitSqlStatementRanges(`${procedure}\nSELECT 1;`, "oracle"))).toEqual([procedure, "SELECT 1"]);
    }
  });

  it("keeps BEGIN TRANSACTION outside Oracle PL/SQL block handling", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("BEGIN TRANSACTION;\nSELECT 1;", "oracle"))).toEqual(["BEGIN TRANSACTION", "SELECT 1"]);
  });

  it("splits large Dameng package bodies without repeated prefix parsing", () => {
    const body = Array.from({ length: 3000 }, (_, index) => `    v_value := v_value + ${index % 10};`).join("\n");
    const packageBody = `CREATE OR REPLACE PACKAGE BODY app.big_pkg AS
  PROCEDURE run IS
    v_value NUMBER := 0;
  BEGIN
${body}
  END run;
END big_pkg;`;
    const sql = `${packageBody}\n/\nSELECT 1;`;
    const startedAt = performance.now();
    const ranges = splitSqlStatementRanges(sql, "dameng");
    const elapsedMs = performance.now() - startedAt;

    expect(rangeSqlTexts(ranges)).toEqual([packageBody, "SELECT 1"]);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("keeps nested GaussDB procedure blocks together", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(gaussDbNestedProcedure, "gaussdb"))).toEqual([gaussDbNestedProcedure]);
  });

  it("separates GaussDB dollar-quoted functions from surrounding statements", () => {
    const ranges = splitSqlStatementRanges(gaussDbDollarQuotedFunctionScript, "gaussdb");
    expect(rangeSqlTexts(ranges)).toEqual([
      "DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_md5_uuid",
      gaussDbDollarQuotedFunctionScript.slice(gaussDbDollarQuotedFunctionScript.indexOf("CREATE"), gaussDbDollarQuotedFunctionScript.lastIndexOf(";\n\nDROP")),
      "DROP FUNCTION IF EXISTS dbx_issue_4572_tmp_missing",
    ]);
  });

  it("separates the issue #4573 GaussDB procedure from following statements", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(gaussDbIssue4573Script, "gaussdb"))).toEqual([gaussDbIssue4573Script.slice(0, gaussDbIssue4573Script.indexOf("\n\nSELECT 1")), "SELECT 1 AS after_procedure", "SELECT 2 AS final_statement"]);
  });

  it("keeps Xugu programmable object DDL together and retains its terminator", () => {
    for (const sql of xuguProgrammableObjectFixtures) {
      const ranges = splitSqlStatementRanges(`${sql}\nSELECT 1;`, "xugu");
      expect(rangeSqlTexts(ranges)).toEqual([sql, "SELECT 1"]);
      expect(ranges[0].sql.trimEnd()).toMatch(/END(?:\s+\w+)?;$/);
    }
  });

  it("splits Xugu package specification without a slash before following SQL", () => {
    const packageSpec = `CREATE OR REPLACE PACKAGE pkg_utils AS
  FUNCTION get_version RETURN VARCHAR2;
  PROCEDURE log_message(msg VARCHAR2);
END pkg_utils;`;
    const forcePackageSpec = `CREATE OR REPLACE FORCE PACKAGE pkg_utils AS
  PROCEDURE ping;
END pkg_utils;`;
    const packageSpecWithoutReplace = `CREATE PACKAGE pkg_utils_without_replace AS
  PROCEDURE ping;
END pkg_utils_without_replace;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(`${packageSpec}\nSELECT 1;`, "xugu"))).toEqual([packageSpec, "SELECT 1"]);
    expect(rangeSqlTexts(splitSqlStatementRanges(`${packageSpec}\n/\nSELECT 1;`, "xugu"))).toEqual([packageSpec, "SELECT 1"]);
    expect(rangeSqlTexts(splitSqlStatementRanges(`${forcePackageSpec}\nSELECT 1;`, "xugu"))).toEqual([forcePackageSpec, "SELECT 1"]);
    expect(rangeSqlTexts(splitSqlStatementRanges(`${packageSpecWithoutReplace}\nSELECT 1;`, "xugu"))).toEqual([packageSpecWithoutReplace, "SELECT 1"]);
  });

  it("keeps an Oracle-style procedure body together for PostgreSQL-family connections", () => {
    const procedureBody = postgresFamilyIssue8979ProcedureScript.slice(0, postgresFamilyIssue8979ProcedureScript.indexOf("\n/"));
    const cases = [
      { databaseType: "postgres" as const, options: undefined },
      { databaseType: "opengauss" as const, options: { compatibilityMode: "PG" } },
    ];

    for (const { databaseType, options } of cases) {
      expect(rangeSqlTexts(splitSqlStatementRanges(postgresFamilyIssue8979ProcedureScript, databaseType, options))).toEqual([procedureBody, "SELECT 1 AS after_procedure"]);
      expect(statementRangeAtCursor(postgresFamilyIssue8979ProcedureScript, indexOf(postgresFamilyIssue8979ProcedureScript, "ROLLBACK"), databaseType, options)?.sql.trim()).toBe(procedureBody);
      expect(statementRangeAtCursor(postgresFamilyIssue8979ProcedureScript, postgresFamilyIssue8979ProcedureScript.length - 1, databaseType, options)?.sql.trim()).toBe("SELECT 1 AS after_procedure");
    }
  });

  it("does not treat PostgreSQL dollar-quoted routines as Oracle-style bodies", () => {
    const functionSql = `CREATE OR REPLACE FUNCTION dbx_issue_8979_pg() RETURNS int AS $$
BEGIN
    RETURN 1;
END;
$$ LANGUAGE plpgsql`;

    for (const databaseType of ["postgres", "opengauss"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(postgresFamilyDollarQuotedFunctionScript, databaseType))).toEqual([functionSql, "SELECT dbx_issue_8979_pg()"]);
      expect(statementRangeAtCursor(postgresFamilyDollarQuotedFunctionScript, indexOf(postgresFamilyDollarQuotedFunctionScript, "RETURN 1"), databaseType)?.sql.trim()).toBe(functionSql);
    }
  });

  it("keeps PostgreSQL BEGIN ATOMIC routine bodies together", () => {
    // Each routine with the text to put the cursor on.
    const routines = [
      [
        `CREATE FUNCTION public.next_two(x integer) RETURNS integer
    LANGUAGE sql
    BEGIN ATOMIC
 SELECT (next_two.x + 1);

 SELECT (next_two.x + 2);
END`,
        "next_two.x + 2",
      ],
      [
        `CREATE OR REPLACE FUNCTION quoted(x text DEFAULT $$($$) RETURNS text /* AS /* nested */ IS */ LANGUAGE sql BEGIN ATOMIC
  SELECT $$ BEGIN ATOMIC END $$; SELECT E'it\\'s;' || $q$ it's; $q$;
END`,
        "$q$ it's",
      ],
      [
        `CREATE FUNCTION spans(begin date, x int DEFAULT CAST('1' AS int)) RETURNS TABLE(a int, b int) BEGIN ATOMIC
  SELECT 2 AS case, 1 AS end; SELECT s.end, CASE WHEN x > 1 THEN 2 END end FROM shift s;
END`,
        "FROM shift",
      ],
      ["CREATE FUNCTION masked(gt int) RETURNS int BEGIN ATOMIC SELECT 3; SELECT 1&gt; END", "1&gt"],
      ["CREATE PROCEDURE nothing() LANGUAGE sql BEGIN ATOMIC END", "nothing"],
    ];
    const script = `${routines.map(([routine]) => `${routine};`).join("\n\n")}   SELECT 1;`;

    for (const { databaseType, options } of [
      { databaseType: "postgres" as const, options: undefined },
      { databaseType: "opengauss" as const, options: { compatibilityMode: "PG" } },
    ]) {
      expect(rangeSqlTexts(splitSqlStatementRanges(script, databaseType, options))).toEqual([...routines.map(([routine]) => routine), "SELECT 1"]);
      for (const [routine, marker] of routines) {
        expect(statementRangeAtCursor(script, indexOf(script, marker), databaseType, options)?.sql.trim()).toBe(routine);
      }
      // Like after any other statement, blanks behind the `;` still belong to the routine.
      expect(statementRangeAtCursor(script, indexOf(script, "  SELECT 1;"), databaseType, options)?.sql.trim()).toBe(routines[routines.length - 1][0]);
    }
  });

  it("does not open a BEGIN ATOMIC body for other uses of the two words", () => {
    for (const routine of [
      "CREATE FUNCTION f(begin atomic) RETURNS int LANGUAGE sql AS 'SELECT 1'",
      "CREATE FUNCTION begin.atomic() RETURNS int LANGUAGE sql AS 'SELECT 1'",
      "CREATE FUNCTION f(begin int, atomic int) RETURNS int LANGUAGE sql RETURN begin + atomic",
      "CREATE FUNCTION f() RETURNS text LANGUAGE sql RETURN $測$ BEGIN ATOMIC $測$",
      "CREATE FUNCTION f() RETURNS int /* a /* b */ BEGIN ATOMIC */ LANGUAGE sql AS 'SELECT 1'",
    ]) {
      expect(rangeSqlTexts(splitSqlStatementRanges(`${routine};\nSELECT 2;`, "postgres"))).toEqual([routine, "SELECT 2"]);
    }

    const procedure = `CREATE PROCEDURE p(atomic IN OUT NUMBER) AS BEGIN
  atomic := 1;
  BEGIN
    NULL;
  END;
  atomic := 2;
END;`;
    for (const databaseType of ["oracle", "opengauss", "postgres"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(`${procedure}\nSELECT 1 FROM dual;`, databaseType))).toEqual([procedure, "SELECT 1 FROM dual"]);
    }
  });

  it("still splits ordinary PostgreSQL statements around a bare slash line", () => {
    const script = `BEGIN;
SELECT 1;
COMMIT;
/
CREATE FUNCTION dbx_issue_8979_sql() RETURNS int AS 'SELECT 1' LANGUAGE sql;
CREATE TRIGGER dbx_issue_8979_trg AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();

SELECT 2;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(script, "postgres"))).toEqual(["BEGIN", "SELECT 1", "COMMIT", "CREATE FUNCTION dbx_issue_8979_sql() RETURNS int AS 'SELECT 1' LANGUAGE sql", "CREATE TRIGGER dbx_issue_8979_trg AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f()", "SELECT 2"]);
  });

  it("keeps openGauss packages together while compatibility metadata is unknown", () => {
    const packageSpec = `CREATE OR REPLACE PACKAGE pkg_utils AS
  FUNCTION get_version RETURN VARCHAR2;
  PROCEDURE log_message(msg VARCHAR2);
END pkg_utils;`;
    const script = `${packageSpec}\n/\nSELECT 1;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(script, "opengauss"))).toEqual([packageSpec, "SELECT 1"]);
  });

  it("splits openGauss A-mode packages without changing PG mode", () => {
    const packageSpec = `CREATE OR REPLACE PACKAGE pkg_utils AS
  FUNCTION get_version RETURN VARCHAR2;
  PROCEDURE log_message(msg VARCHAR2);
END pkg_utils;`;
    const script = `${packageSpec}\n/\nSELECT 1;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(script, "opengauss", { compatibilityMode: "A" }))).toEqual([packageSpec, "SELECT 1"]);
    expect(rangeSqlTexts(splitSqlStatementRanges(script, "opengauss", { compatibilityMode: "PG" }))).not.toEqual([packageSpec, "SELECT 1"]);
  });

  it("splits a declaration-only Oracle package body before following DML", () => {
    const packageBody = `CREATE OR REPLACE PACKAGE BODY packageName IS
null;
END packageName;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(`${packageBody}\nSELECT * FROM goods;`, "oracle"))).toEqual([packageBody, "SELECT * FROM goods"]);
    expect(rangeSqlTexts(splitSqlStatementRanges(`${packageBody}\n/\nSELECT * FROM goods;`, "oracle"))).toEqual([packageBody, "SELECT * FROM goods"]);
  });

  it("splits plain CREATE TYPE AS OBJECT on semicolon without waiting for END", () => {
    const sql = "CREATE OR REPLACE TYPE address_t AS OBJECT (id INT);\nSELECT 1;";
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "xugu"))).toEqual(["CREATE OR REPLACE TYPE address_t AS OBJECT (id INT)", "SELECT 1"]);
    expect(rangeSqlTexts(splitSqlStatementRanges("CREATE TYPE address_t_without_replace AS OBJECT (id INT);\nSELECT 1;", "xugu"))).toEqual(["CREATE TYPE address_t_without_replace AS OBJECT (id INT)", "SELECT 1"]);
  });

  it("keeps Oracle-style CASE expressions inside Xugu and Oracle routines", () => {
    const routine = `CREATE OR REPLACE FUNCTION dbx_case_expr RETURN NUMBER AS
BEGIN
  RETURN CASE WHEN 1 = 1 THEN CASE WHEN 2 = 2 THEN 1 ELSE 2 END ELSE 0 END;
END;`;
    const caseStatementRoutine = `CREATE OR REPLACE PROCEDURE dbx_case_statement AS
BEGIN
  CASE WHEN 1 = 1 THEN NULL; ELSE NULL; END CASE;
END;`;

    for (const database of ["xugu", "oracle"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(`${routine}\nSELECT 1;`, database))).toEqual([routine, "SELECT 1"]);
      expect(rangeSqlTexts(splitSqlStatementRanges(`${caseStatementRoutine}\nSELECT 1;`, database))).toEqual([caseStatementRoutine, "SELECT 1"]);
    }
  });

  it("keeps DECODE consecutive CASE expressions inside Oracle-family procedures", () => {
    // Punctuation between `end` and the next `case` must not look like PL/SQL `END CASE`.
    const procedure = `CREATE OR REPLACE PROCEDURE dm.sp_demo IS
BEGIN
  INSERT INTO t(c)
  SELECT decode(
    company_no,
    'A', (case when x = 1 then 'one' else 'other' end),
    'B', (case when y = 2 then 'two' else 'other' end)
  ) as business_type_name
  FROM src;
  COMMIT;
EXCEPTION
  WHEN OTHERS THEN
    NULL;
END sp_demo;`;

    for (const database of ["oracle", "oceanbase-oracle"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(procedure, database))).toEqual([procedure]);
    }
  });

  it("keeps SAP HANA DO blocks together", () => {
    const ranges = splitSqlStatementRanges(sapHanaDoBlockFixture, "saphana");

    expect(rangeSqlTexts(ranges)).toEqual([sapHanaDoBlockFixture.slice(0, sapHanaDoBlockFixture.indexOf("\nSELECT 2")), "SELECT 2 FROM DUMMY"]);
    expect(ranges[0].sql).toContain('SELECT 1 AS "Result" FROM DUMMY;');
    expect(ranges[0].sql).toContain("END;");
  });

  it("keeps consecutive nested SAP HANA blocks inside their DO block", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges(sapHanaDoBlockWithConsecutiveBlocksFixture, "saphana"))).toEqual([sapHanaDoBlockWithConsecutiveBlocksFixture.slice(0, sapHanaDoBlockWithConsecutiveBlocksFixture.indexOf("\nSELECT 3")), "SELECT 3 FROM DUMMY"]);
  });

  it("keeps SAP HANA ALTER PROCEDURE bodies together", () => {
    const sql = `ALTER PROCEDURE PUBLIC.P
LANGUAGE SQLSCRIPT
SQL SECURITY INVOKER
AS
BEGIN
  DECLARE v INT;
  SELECT 1 INTO v FROM DUMMY;
END;
SELECT 2 FROM DUMMY;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "saphana"))).toEqual([sql.slice(0, sql.indexOf("\nSELECT 2")), "SELECT 2 FROM DUMMY"]);
  });

  it("keeps nested CASE expressions in a SAP HANA procedure GROUP BY together", () => {
    const sql = `ALTER PROCEDURE PUBLIC.P
LANGUAGE SQLSCRIPT
SQL SECURITY INVOKER
AS
BEGIN
  T = SELECT 1 FROM DUMMY
  GROUP BY
    CASE WHEN KHLX='老客' THEN CASE WHEN SCYEAR='0000' THEN NULL ELSE SCYEAR END ELSE LEFT(CASE WHEN SCDAT_OLD='00000000' THEN NULL ELSE SCDAT_OLD END,4) END,
    CASE WHEN KHLX='老客' THEN CASE WHEN SCDAT='00000000' THEN NULL ELSE SCDAT END ELSE (CASE WHEN SCDAT_OLD='00000000' THEN NULL ELSE SCDAT_OLD END)END;
END;
SELECT 2 FROM DUMMY;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "saphana"))).toEqual([sql.slice(0, sql.indexOf("\nSELECT 2")), "SELECT 2 FROM DUMMY"]);
  });

  it("keeps single-line SAP HANA blocks together: %s", () => {
    for (const sql of ["DO BEGIN T = SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END FROM DUMMY; END;", "do begin t = select 1 from dummy; end;"]) {
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, "saphana"))).toEqual([sql]);
    }
  });

  it("still splits SAP HANA ALTER PROCEDURE metadata commands", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("ALTER PROCEDURE PUBLIC.P RECOMPILE; SELECT 1 FROM DUMMY;", "saphana"))).toEqual(["ALTER PROCEDURE PUBLIC.P RECOMPILE", "SELECT 1 FROM DUMMY"]);
  });

  it("keeps SQLite CREATE TRIGGER blocks together", () => {
    const trigger = `CREATE TRIGGER orders_audit AFTER INSERT ON orders
BEGIN
  INSERT INTO audit VALUES (NEW.id, CASE WHEN NEW.total > 100 THEN 'big' ELSE 'small' END);
  UPDATE stats SET n = n + 1;
END;`;
    const sql = `CREATE TABLE orders(id INTEGER PRIMARY KEY, total REAL);\n${trigger}\nINSERT INTO orders(total) VALUES (9.5);`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlite"))).toEqual(["CREATE TABLE orders(id INTEGER PRIMARY KEY, total REAL)", trigger, "INSERT INTO orders(total) VALUES (9.5)"]);
    expect(rangeSqlTexts(splitSqlStatementRanges("CREATE TEMP TRIGGER t AFTER DELETE ON a BEGIN DELETE FROM b; DELETE FROM c; END; SELECT 1;", "sqlite"))).toEqual(["CREATE TEMP TRIGGER t AFTER DELETE ON a BEGIN DELETE FROM b; DELETE FROM c; END;", "SELECT 1"]);
  });

  it.each(["sqlite", "rqlite", "turso", "cloudflare-d1"] as const)("separates the statement after a %s trigger with WHEN CASE ... END BEGIN", (databaseType) => {
    const trigger = "CREATE TRIGGER t AFTER INSERT ON a WHEN CASE WHEN NEW.x > 0 THEN 1 ELSE 0 END BEGIN\n  INSERT INTO b VALUES (CASE WHEN NEW.x = 1 THEN 0 ELSE NEW.x END);\n  UPDATE c SET n = n + 1; /* body */ END;";
    expect(rangeSqlTexts(splitSqlStatementRanges(`${trigger} SELECT 1;`, databaseType))).toEqual([trigger, "SELECT 1"]);
  });

  it.each(["[END]", "`END`", '"END"', "[BEGIN]", "`BEGIN`"])("keeps a SQLite trigger together when a quoted identifier is %s", (name) => {
    const trigger = `CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO ${name} VALUES (1); DELETE FROM b; END;`;
    expect(rangeSqlTexts(splitSqlStatementRanges(`${trigger} SELECT 1;`, "sqlite"))).toEqual([trigger, "SELECT 1"]);
  });

  it("keeps Firebird CREATE OR ALTER TRIGGER blocks together (#12407)", () => {
    const trigger = `CREATE OR ALTER TRIGGER "WL_FYD_TP_AU" FOR "WL_FYD" ACTIVE
AFTER UPDATE
as
begin
  /* Trigger text */
  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN
  BEGIN
    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;
  END
end;`;
    const sql = `${trigger}\nSELECT 2 FROM RDB$DATABASE;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "firebird"))).toEqual([trigger, "SELECT 2 FROM RDB$DATABASE"]);
  });

  it("keeps Firebird procedure with local DECLARE statements together (#12407)", () => {
    const procedure = `CREATE OR ALTER PROCEDURE SP_GET_USER (USER_ID INT)
RETURNS (USERNAME VARCHAR(50), TOTAL_AMOUNT NUMERIC(18, 2))
AS
DECLARE VARIABLE V_TEMP NUMERIC(18, 2);
DECLARE VARIABLE V_STATUS INT;
BEGIN
  SELECT FIRST 1 NAME FROM USERS WHERE ID = :USER_ID INTO :USERNAME;
  V_TEMP = 100.50;
  TOTAL_AMOUNT = :V_TEMP;
  SUSPEND;
END;`;
    const sql = `${procedure}\nSELECT 1 FROM RDB$DATABASE;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "firebird"))).toEqual([procedure, "SELECT 1 FROM RDB$DATABASE"]);
  });

  it("keeps Firebird procedures with IF, FOR and WHILE bodies together", () => {
    const procedure = `CREATE OR ALTER PROCEDURE SP_FLAGS
RETURNS (N INT)
AS
DECLARE VARIABLE I INT = 0;
BEGIN
  IF (I = 0) THEN
  BEGIN
    N = 1;
  END
  ELSE
    N = 2;
  FOR SELECT ID FROM USERS INTO :N DO
  BEGIN
    SUSPEND;
  END
  WHILE (I < 3) DO
  BEGIN
    I = I + 1;
  END
END;`;
    const sql = `${procedure}\nSELECT 1 FROM RDB$DATABASE;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "firebird"))).toEqual([procedure, "SELECT 1 FROM RDB$DATABASE"]);
  });

  it("keeps Firebird EXECUTE BLOCK anonymous blocks together (#12407)", () => {
    const block = `EXECUTE BLOCK
RETURNS (OUT_ID INT)
AS
DECLARE VARIABLE I INT;
BEGIN
  I = 0;
  WHILE (I < 10) DO
  BEGIN
    I = I + 1;
  END
  OUT_ID = I;
  SUSPEND;
END;`;
    const sql = `${block}\nSELECT 1 FROM RDB$DATABASE;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "firebird"))).toEqual([block, "SELECT 1 FROM RDB$DATABASE"]);
  });

  it("still splits Firebird ALTER TRIGGER metadata commands (#12407)", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("ALTER TRIGGER TR_USERS INACTIVE; SELECT 1 FROM RDB$DATABASE;", "firebird"))).toEqual(["ALTER TRIGGER TR_USERS INACTIVE", "SELECT 1 FROM RDB$DATABASE"]);
  });

  it("keeps DB2 SQL PL procedure with internal DECLARE statements together", () => {
    const procedure = `CREATE OR REPLACE PROCEDURE NRCBREPORT.P_XRXC (
	IN IN_DATE VARCHAR(20),
	OUT OUT_SQLCODE INTEGER,
	OUT OUT_MSG VARCHAR(255)
)
	SPECIFIC XRXC
	LANGUAGE SQL
BEGIN
	DECLARE ACCOUNTING_DATE DATE;
	DECLARE V_IDS BIGINT DEFAULT 1;

	SET ACCOUNTING_DATE = DATE(TO_DATE(IN_DATE,'yyyy-MM-dd'));

	DECLARE GLOBAL TEMPORARY TABLE SESSION.TEMP_X (
	CUSTNO INTEGER,
	LAST_FUNDVOL DECIMAL(16,2)
	) ON COMMIT PRESERVE ROWS;

	INSERT INTO SESSION.TEMP_X
	SELECT CUSTNO, LAST_FUNDVOL FROM FDS.FWS_BAL_FUND WHERE EFF_DT <= ACCOUNTING_DATE;
END;`;
    const sql = `${procedure}\nSELECT 1 FROM SYSIBM.SYSDUMMY1;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "db2"))).toEqual([procedure, "SELECT 1 FROM SYSIBM.SYSDUMMY1"]);
  });

  it("keeps a DB2 routine whose body mixes loops, labeled compounds and CASE expressions together", () => {
    const procedure = `CREATE PROCEDURE P_BALANCE ()
	DYNAMIC RESULT SETS 0
	MODIFIES SQL DATA
	LANGUAGE SQL
BEGIN
	DECLARE V_IDS BIGINT DEFAULT 1;
	DECLARE V_TOTAL BIGINT DEFAULT 0;
	DECLARE V_VOL DECIMAL(16,2) DEFAULT 0;
	LOOP_DX_1:
	LOOP
		IF (V_IDS <= V_TOTAL) THEN
			SET V_VOL = (SELECT CASE WHEN V_IDS > 1 THEN LAST_FUNDVOL ELSE 0 END FROM SESSION.TEMP_BAL WHERE IDS = V_IDS);
			LOOP_DX_2:
			LOOP
				INSERT INTO SESSION.LICAI_MX SELECT * FROM SESSION.TEMP_BAL WHERE IDS = V_IDS;
				SET V_IDS = V_IDS + 1;
			END LOOP LOOP_DX_2;
		ELSE
			LEAVE LOOP_DX_1;
		END IF;
	END LOOP LOOP_DX_1;
	GOTO ERROR_RETURN;
	ERROR_RETURN:
	ROLLBACK;
END;`;
    const sql = `${procedure}\nSELECT 1 FROM SYSIBM.SYSDUMMY1;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "db2"))).toEqual([procedure, "SELECT 1 FROM SYSIBM.SYSDUMMY1"]);
  });

  it("keeps a DB2 routine closed by a bare END without a trailing semicolon", () => {
    const procedure = `CREATE PROCEDURE P_NO_TRAILING ()
	LANGUAGE SQL
BEGIN
	DELETE FROM NRCBREPORT.T_TARGET WHERE DATE_ID = '2026-01-01';
	INSERT INTO NRCBREPORT.T_TARGET SELECT * FROM NRCBREPORT.T_SOURCE;
END`;
    const sql = `${procedure}\n\n-- trailing script comment`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "db2"))).toEqual([procedure]);
  });

  it("ends a DB2 routine at its closing END; and splits the following statements", () => {
    const sql = `CREATE PROCEDURE P_TWO ()
	LANGUAGE SQL
BEGIN
	INSERT INTO T_A VALUES (1);
END;
SELECT 1 FROM SYSIBM.SYSDUMMY1;
SELECT 2 FROM SYSIBM.SYSDUMMY1;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "db2"))).toEqual([sql.slice(0, sql.indexOf("\nSELECT 1")), "SELECT 1 FROM SYSIBM.SYSDUMMY1", "SELECT 2 FROM SYSIBM.SYSDUMMY1"]);
  });

  it("still splits DB2 scalar CREATE FUNCTION without a body block", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42;", "db2"))).toEqual(["CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42"]);
    expect(rangeSqlTexts(splitSqlStatementRanges("CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42; SELECT 1 FROM SYSIBM.SYSDUMMY1;", "db2"))).toEqual(["CREATE FUNCTION F_ANSWER() RETURNS INTEGER RETURN 42", "SELECT 1 FROM SYSIBM.SYSDUMMY1"]);
  });

  it("does not give DB2 routine-block handling to other databases", () => {
    const sql = `CREATE PROCEDURE P_BAD ()
	LANGUAGE SQL
BEGIN
	INSERT INTO T_A VALUES (1);
END;
SELECT 1 FROM SYSIBM.SYSDUMMY1;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "postgres")).length).toBeGreaterThan(1);
  });

  it("keeps a large DB2 routine body together and resets the scan for following statements", () => {
    const innerStatements = Array.from({ length: 2000 }, (_, index) => `\tSET counter_${index + 1} = counter_${index + 1} + 1;`).join("\n");
    const firstRoutine = `CREATE PROCEDURE P_LARGE ()
	LANGUAGE SQL
BEGIN
	DECLARE counter_1 INTEGER DEFAULT 0;
	LOOP_OUTER:
	LOOP
		WHILE counter_1 < 10 DO
			CASE
				WHEN counter_1 > 5 THEN
					SET marker_1 = marker_1 + 1;
				ELSE
					SET marker_2 = marker_2 + 1;
			END CASE;
		END WHILE;
	END LOOP LOOP_OUTER;
${innerStatements}
END;`;
    const secondRoutine = `CREATE PROCEDURE P_LARGE_2 ()
	LANGUAGE SQL
BEGIN
	SET done_1 = 1;
END;`;
    const trailing = ["SELECT 1 FROM SYSIBM.SYSDUMMY1;", "SELECT 2 FROM SYSIBM.SYSDUMMY1;", "UPDATE T SET C = 1;", "DELETE FROM T WHERE ID = 2;", "INSERT INTO T VALUES (3);", "CALL P_OTHER();"];
    const sql = [firstRoutine, ...trailing, secondRoutine].join("\n");

    const statements = splitSqlStatementRanges(sql, "db2");
    // The 2000 inner SETs, the labeled loops and the CASE all stay inside the routine;
    // the routine + 6 ordinary statements + the second routine split exactly.
    expect(statements).toHaveLength(8);
    expect(statements[0].sql).toBe(firstRoutine);
    expect(statements[7].sql).toBe(secondRoutine);
    expect(statements.slice(1, 7).map((statement) => statement.sql.trim())).toEqual(trailing.map((statement) => statement.slice(0, -1)));
    expect(statements.slice(1, 7).every((statement) => !statement.sql.includes("SET counter_") && !statement.sql.includes("SET marker_"))).toBe(true);
  });

  it("keeps the reported INSERT ... ON CONFLICT ... SET as one statement (#17195)", () => {
    const sql = `INSERT INTO public.data_test
 VALUES ('1')
 ON CONFLICT (test)
   SET test = '2';`;
    const expected = sql.slice(0, -1).trim();

    for (const databaseType of ["postgres", undefined] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual([expected]);
      expect(rangeSqlTexts(executableStatementRanges(sql, databaseType))).toEqual([expected]);
      expect(statementRangeAtCursor(sql, indexOf(sql, "SET"), databaseType)?.sql.trim()).toBe(expected);
    }
  });

  it("keeps PostgreSQL ON CONFLICT DO UPDATE and DO NOTHING actions with the INSERT", () => {
    const doUpdate = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON CONFLICT (id)
DO UPDATE SET name = excluded.name;`;
    const doUpdateNextLineSet = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON CONFLICT (id) DO UPDATE
SET name = excluded.name;`;
    const doUpdateNextLineUpdate = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON CONFLICT (id) DO
UPDATE SET name = excluded.name;`;
    const doNothing = `INSERT INTO users (id)
VALUES (1)
ON CONFLICT (id)
DO NOTHING;`;
    const commentedConflictTarget = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON /* conflict target */ CONFLICT (id)
DO UPDATE SET name = excluded.name;`;
    const predicateReservedIdentifier = `INSERT INTO users (id, active)
VALUES (1, true)
ON CONFLICT (id) WHERE set IS TRUE
DO NOTHING;`;
    const predicateDoIdentifier = `INSERT INTO users (id, active)
VALUES (1, true)
ON CONFLICT (id) WHERE do IS TRUE
DO NOTHING;`;
    const predicateSetIdentifierBeforeSetLine = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON CONFLICT (id) WHERE set IS TRUE DO UPDATE
SET name = excluded.name;`;

    for (const databaseType of ["postgres", "sqlite"] as const) {
      for (const sql of [doUpdate, doUpdateNextLineSet, doUpdateNextLineUpdate, doNothing, commentedConflictTarget, predicateReservedIdentifier, predicateDoIdentifier, predicateSetIdentifierBeforeSetLine]) {
        const expected = sql.slice(0, -1);
        expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual([expected]);
        expect(rangeSqlTexts(executableStatementRanges(sql, databaseType))).toEqual([expected]);
        expect(statementRangeAtCursor(sql, indexOf(sql, "CONFLICT"), databaseType)?.sql.trim()).toBe(expected);
      }
    }
  });

  it("keeps the upsert action when the conflict-target predicate ends in an identifier named do (#17212)", () => {
    const reportedRepro = `INSERT INTO t(a,b) VALUES(1,2) ON CONFLICT (id) WHERE x = do
DO NOTHING;`;
    const doUpdate = `INSERT INTO users (id, active)
VALUES (1, true)
ON CONFLICT (id) WHERE active = do
DO UPDATE SET active = excluded.active;`;
    const doUpdateNextLineUpdate = `INSERT INTO users (id, active)
VALUES (1, true)
ON CONFLICT (id) WHERE active = do DO
UPDATE SET active = excluded.active;`;

    for (const databaseType of ["postgres", "sqlite"] as const) {
      for (const sql of [reportedRepro, doUpdate, doUpdateNextLineUpdate]) {
        const expected = sql.slice(0, -1);
        expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual([expected]);
        expect(rangeSqlTexts(executableStatementRanges(sql, databaseType))).toEqual([expected]);
        expect(statementRangeAtCursor(sql, indexOf(sql, "ON CONFLICT"), databaseType)?.sql.trim()).toBe(expected);
      }
    }
  });

  it("keeps the conflict-clause SET continuation when the conflict target contains a set identifier (#17212)", () => {
    const reportedSetIdentifier = `INSERT INTO t(a,b) VALUES(1,2) ON CONFLICT (id) WHERE x = set
SET a = 1;`;
    const predicateSetIdentifier = `INSERT INTO users (id, name, set)
VALUES (1, 'A', true)
ON CONFLICT (id) WHERE set IS TRUE
SET name = excluded.name;`;

    for (const databaseType of ["postgres", "sqlite"] as const) {
      for (const sql of [reportedSetIdentifier, predicateSetIdentifier]) {
        const expected = sql.slice(0, -1);
        expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual([expected]);
        expect(rangeSqlTexts(executableStatementRanges(sql, databaseType))).toEqual([expected]);
        expect(statementRangeAtCursor(sql, indexOf(sql, "ON CONFLICT"), databaseType)?.sql.trim()).toBe(expected);
      }

      // A SET that already opened its assignment still ends the statement.
      for (const sql of [
        `INSERT INTO t(a,b) VALUES(1,2) ON CONFLICT (id) DO UPDATE SET a = excluded.a
SET statement_timeout = 0;`,
        `INSERT INTO t(a,b) VALUES(1,2) ON CONFLICT (id) SET a = 2
SET statement_timeout = 0;`,
      ]) {
        const statements = rangeSqlTexts(executableStatementRanges(sql, databaseType));
        expect(statements).toHaveLength(2);
        expect(statements[1]).toBe("SET statement_timeout = 0");
      }
    }
  });

  it("splits the shared backend parity fixture into the recorded statement counts", () => {
    // `crates/dbx-sql-core/src/sql.rs` asserts the same counts through
    // `split_statement_range_at_blank_lines`, so the two splitters cannot drift
    // apart silently. The fixture cases are PostgreSQL-shaped.
    const cases = JSON.parse(readFileSync(resolve(process.cwd(), "crates/dbx-sql-core/tests/fixtures/sql_split_parity.json"), "utf8")) as Array<{
      name: string;
      sql: string;
      statements: number;
    }>;
    expect(cases.length).toBeGreaterThan(0);
    for (const { name, sql, statements } of cases) {
      expect(rangeSqlTexts(executableStatementRanges(sql, "postgres")), name).toHaveLength(statements);
    }
  });

  it("keeps MySQL ON DUPLICATE KEY UPDATE actions with the INSERT", () => {
    const nextLineUpdate = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON DUPLICATE KEY
UPDATE name = 'A';`;
    const inlineUpdate = `INSERT INTO users (id, name)
VALUES (1, 'A')
ON DUPLICATE KEY UPDATE name = 'A';`;

    for (const sql of [nextLineUpdate, inlineUpdate]) {
      const expected = sql.slice(0, -1);
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual([expected]);
      expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([expected]);
      expect(statementRangeAtCursor(sql, indexOf(sql, "ON DUPLICATE KEY"), "mysql")?.sql.trim()).toBe(expected);
    }
  });

  it("keeps upsert actions attached without merging following statements or string literals (#17195)", () => {
    const upsert = `INSERT INTO t (id, note)
VALUES (1, 'ON CONFLICT (id); SET x = 1')
ON CONFLICT (id)
DO UPDATE SET note = excluded.note`;
    const doNothing = `INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
    const script = `${upsert};
UPDATE t SET note = 'done';
SELECT 1;`;
    expect(rangeSqlTexts(executableStatementRanges(script, "postgres"))).toEqual([upsert, "UPDATE t SET note = 'done'", "SELECT 1"]);
    expect(rangeSqlTexts(executableStatementRanges(`${doNothing}\nUPDATE t SET note = 'done';`, "postgres"))).toEqual([doNothing, "UPDATE t SET note = 'done'"]);
    expect(rangeSqlTexts(executableStatementRanges(`${doNothing}\nSET statement_timeout = 0;`, "postgres"))).toEqual([doNothing, "SET statement_timeout = 0"]);

    const stringLines = `INSERT INTO audit (note)
VALUES ('line 1
ON CONFLICT (x)
SET x = 1;');
SELECT 1;`;
    expect(rangeSqlTexts(executableStatementRanges(stringLines, "postgres"))).toEqual([`INSERT INTO audit (note)\nVALUES ('line 1\nON CONFLICT (x)\nSET x = 1;')`, "SELECT 1"]);
  });
});

describe("statementRangeAtCursor", () => {
  it("splits Elasticsearch REST requests without semicolons", () => {
    const sql = `# node information
GET /_nodes/stats/jvm?pretty

// search orders
POST /orders/_search
{
  "query": { "match_all": {} }
}

HEAD /orders`;

    for (const databaseType of ["elasticsearch", "easysearch", "meilisearch"] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, databaseType))).toEqual(["GET /_nodes/stats/jvm?pretty", 'POST /orders/_search\n{\n  "query": { "match_all": {} }\n}', "HEAD /orders"]);
      expect(hasMultipleExecutionTargets(sql, databaseType)).toBe(true);
    }
  });

  it("targets the Elasticsearch request following a comment", () => {
    const sql = "# JVM statistics\nGET /_nodes/stats/jvm?pretty\n\nGET /_cluster/health";

    expect(statementRangeAtCursor(sql, indexOf(sql, "JVM"), "elasticsearch")?.sql).toBe("GET /_nodes/stats/jvm?pretty");
    expect(statementRangeAtCursor(sql, indexOf(sql, "cluster"), "elasticsearch")?.sql).toBe("GET /_cluster/health");
  });

  it("splits and targets Elasticsearch requests after block comments", () => {
    const sql = `/* node information
   including JVM details */
GET /_nodes/stats/jvm?pretty

/* cluster information */
GET /_cluster/health`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "elasticsearch"))).toEqual(["GET /_nodes/stats/jvm?pretty", "GET /_cluster/health"]);
    expect(statementRangeAtCursor(sql, indexOf(sql, "JVM details"), "elasticsearch")?.sql).toBe("GET /_nodes/stats/jvm?pretty");
    expect(statementRangeAtCursor(sql, indexOf(sql, "cluster information"), "elasticsearch")?.sql).toBe("GET /_cluster/health");
  });

  it("ignores request-looking lines inside Elasticsearch block comments", () => {
    const sql = `GET /_cluster/health

/* disabled cleanup
DELETE /important-index
*/
GET /_cat/indices`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "elasticsearch"))).toEqual(["GET /_cluster/health", "GET /_cat/indices"]);
    expect(statementRangeAtCursor(sql, indexOf(sql, "important-index"), "elasticsearch")?.sql).toBe("GET /_cat/indices");
  });

  it("returns the first statement when the cursor is inside it", () => {
    const sql = "SELECT 1;\nSELECT 2;";
    const pos = indexOf(sql, "1");
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("returns the second statement when the cursor is inside it", () => {
    const sql = "SELECT 1;\nSELECT 2;";
    const pos = indexOf(sql, "2");
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 2");
  });

  it("returns the statement when the cursor is in indentation before it", () => {
    const sql = "SELECT 1;\n    SELECT 2;";
    const indentationPos = sql.indexOf("    SELECT 2") + 2;
    const range = statementRangeAtCursor(sql, indentationPos);
    expect(range?.sql.trim()).toBe("SELECT 2");
  });

  it("returns the previous statement when the cursor is in same-line whitespace after its semicolon", () => {
    const sql = "SELECT 1;   SELECT 2;";
    const gapPos = sql.indexOf(";") + 2;
    const range = statementRangeAtCursor(sql, gapPos);
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("returns the previous statement when the cursor is just after its semicolon before a later statement", () => {
    const sql = "SELECT *\nFROM system_dept;\n\nSELECT *\nFROM sys;";
    const gapPos = sql.indexOf(";") + 1;
    const range = statementRangeAtCursor(sql, gapPos);
    expect(range?.sql.trim()).toBe("SELECT *\nFROM system_dept");
  });

  it("returns the previous statement when the cursor sits after a trailing line comment behind its semicolon", () => {
    // 复现场景：每条语句以 `; -- 备注` 结尾，光标停在第一条的行尾注释之后
    const sql = "SELECT T.*,T.ROWID FROM offer t WHERE t.offer_name = 'V3 Red Mi'; -- 114808\nSELECT T.*,T.ROWID FROM offer t WHERE t.offer_name = 'Emery Mann-6264-postpaid-2'; -- 127923";
    const pos = sql.indexOf("\n");
    const range = statementRangeAtCursor(sql, pos, "oracle");
    expect(range?.sql).toBe("SELECT T.*,T.ROWID FROM offer t WHERE t.offer_name = 'V3 Red Mi'");
  });

  it("returns the current statement when the cursor is inside the trailing line comment", () => {
    const sql = "SELECT 1; -- 114808\nSELECT 2; -- 127923";
    const pos = sql.indexOf("114808") + 2;
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("returns the current statement when the cursor is after a trailing block comment behind its semicolon", () => {
    const sql = "SELECT 1; /* 备注 */\nSELECT 2;";
    const pos = sql.indexOf("\n");
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("returns the current statement after a multiline trailing block comment", () => {
    const sql = "SELECT 1; /* 第一行\n第二行 */\nSELECT 2;";
    const pos = sql.indexOf("*/") + 2;
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("still returns the next statement when the cursor is at the start of its line after a trailing comment", () => {
    // 回归：换行后的光标不再归属上一条语句
    const sql = "SELECT 1; -- 114808\nSELECT 2; -- 127923";
    const pos = sql.indexOf("SELECT 2");
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 2");
  });

  it("keeps a semicolon-line-end cursor on the current multi-line statement", () => {
    const sql = "SELECT *\nFROM system_dept;";
    const gapPos = sql.indexOf(";") + 1;
    const range = statementRangeAtCursor(sql, gapPos);
    expect(range?.sql.trim()).toBe("SELECT *\nFROM system_dept");
  });

  it("keeps a standalone next-line semicolon cursor on the current multi-line statement", () => {
    const sql = "SELECT *\nFROM system_dept\n;\n\nSELECT * FROM sys;";
    const delimiterPos = sql.indexOf(";");

    expect(statementRangeAtCursor(sql, delimiterPos)?.sql.trim()).toBe("SELECT *\nFROM system_dept");
    expect(statementRangeAtCursor(sql, delimiterPos + 1)?.sql.trim()).toBe("SELECT *\nFROM system_dept");
  });

  it("assigns a standalone trailing semicolon to the final soft statement", () => {
    const sql = "SELECT * FROM `t_0001`\nSELECT * FROM `t_0001` LIMIT 1\n;";
    const delimiterPos = sql.lastIndexOf(";");

    expect(statementRangeAtCursor(sql, delimiterPos, "mysql")?.sql).toBe("SELECT * FROM `t_0001` LIMIT 1");
    expect(statementRangeAtCursor(sql, delimiterPos + 1, "mysql")?.sql).toBe("SELECT * FROM `t_0001` LIMIT 1");
  });

  it("returns the next same-line statement when the cursor is inside it", () => {
    const sql = "SELECT 1;   SELECT 2;";
    const pos = indexOf(sql, "SELECT 2") + 1;
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 2");
  });

  it("returns a statement even without a trailing semicolon", () => {
    const sql = "SELECT 1";
    const pos = indexOf(sql, "1");
    const range = statementRangeAtCursor(sql, pos);
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("stops at the next top-level statement start when the cursor statement has no semicolon", () => {
    const sql = "SELECT 1\nSELECT 2;\nSELECT 3;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "1"));
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("returns the later top-level statement when earlier statements are missing semicolons", () => {
    const sql = "SELECT 1\nSELECT 2;\nSELECT 3;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "2"));
    expect(range?.sql.trim()).toBe("SELECT 2");
  });

  it("keeps newline set-operation SELECT operands with the cursor statement", () => {
    const sql = "select * from tbA\nunion\nselect * from tbB";
    const expected = "select * from tbA\nunion\nselect * from tbB";

    expect(statementRangeAtCursor(sql, indexOf(sql, "tbA"))?.sql.trim()).toBe(expected);
    expect(statementRangeAtCursor(sql, indexOf(sql, "tbB"))?.sql.trim()).toBe(expected);
  });

  it("keeps a trailing-whitespace cursor on a multi-line WITH statement tail", () => {
    const sql = "WITH x AS (SELECT 1)\nSELECT 2   \nSELECT 3;";
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;

    for (const pos of [contentEnd, contentEnd + 1, contentEnd + 2]) {
      expect(statementRangeAtCursor(sql, pos)?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
    }
  });

  it("keeps a trailing-whitespace cursor on a UNION operand tail", () => {
    const sql = "SELECT 1\nUNION\nSELECT 2   \nSELECT 3;";
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;

    expect(statementRangeAtCursor(sql, contentEnd + 1)?.sql).toBe("SELECT 1\nUNION\nSELECT 2");
    expect(statementRangeAtCursor(sql, contentEnd + 2)?.sql).toBe("SELECT 1\nUNION\nSELECT 2");
  });

  it("keeps a trailing-whitespace cursor on an EXPLAIN target tail", () => {
    const sql = "EXPLAIN\nSELECT 2   \nSELECT 3;";
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;

    expect(statementRangeAtCursor(sql, contentEnd + 1)?.sql).toBe("EXPLAIN\nSELECT 2");
  });

  it("does not swallow the following statement when a trailing-whitespace cursor sits on a semicolon-terminated multi-line statement tail", () => {
    const sql = "SELECT 0;\nWITH x AS (SELECT 1)\nSELECT 2   \nSELECT 3;";
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;

    expect(statementRangeAtCursor(sql, contentEnd + 1)?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
    expect(statementRangeAtCursor(sql, contentEnd + 2)?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
  });

  it("keeps a trailing-whitespace cursor on a non-final line of a multi-line middle statement (no semicolons before)", () => {
    // Reported repro: spaces after `AS uu`, `WHERE id = 2` follows on the next line.
    const expected = "SELECT * FROM `users` AS uu   \nWHERE id = 2";
    const positions = trailingSpacePositionsAfter(screenshotSqlNoSemi, "uu");

    expect(positions.length).toBeGreaterThan(0);
    for (const pos of positions) {
      expect(statementRangeAtCursor(screenshotSqlNoSemi, pos, "mysql")?.sql).toBe(expected);
    }
  });

  it("keeps a trailing-whitespace cursor on a non-final line of a multi-line middle statement (semicolons before)", () => {
    const expected = "SELECT * FROM `users` AS uu   \nWHERE id = 2";
    const positions = trailingSpacePositionsAfter(screenshotSqlWithSemi, "uu");

    expect(positions.length).toBeGreaterThan(0);
    for (const pos of positions) {
      expect(statementRangeAtCursor(screenshotSqlWithSemi, pos, "mysql")?.sql).toBe(expected);
    }
  });

  it("keeps a trailing-whitespace cursor on the last line of a multi-line middle statement", () => {
    const sql = "SELECT 1;\nSELECT * FROM `users` AS uu\nWHERE id = 2   \nSELECT * FROM `orders`;";
    const expected = "SELECT * FROM `users` AS uu\nWHERE id = 2";
    const positions = trailingSpacePositionsAfter(sql, "= 2");

    expect(positions.length).toBeGreaterThan(0);
    for (const pos of positions) {
      expect(statementRangeAtCursor(sql, pos, "mysql")?.sql).toBe(expected);
    }
  });

  it("keeps newline set-operation operands with ALL modifiers together", () => {
    const sql = "select * from tbA\nunion all\nselect * from tbB\nSELECT * FROM logs;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "tbA"));

    expect(range?.sql.trim()).toBe("select * from tbA\nunion all\nselect * from tbB");
  });

  it("keeps a multi-line select together when continuation lines do not start statements", () => {
    const sql = "SELECT id,\n  name\nFROM users\nWHERE active = 1\nSELECT * FROM logs;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "name"));
    expect(range?.sql.trim()).toBe("SELECT id,\n  name\nFROM users\nWHERE active = 1");
  });

  it("keeps a CTE main query with its WITH statement", () => {
    const sql = "WITH active_users AS (\n  SELECT * FROM users\n)\nSELECT * FROM active_users\nSELECT * FROM logs;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "active_users", 2));
    expect(range?.sql.trim()).toBe("WITH active_users AS (\n  SELECT * FROM users\n)\nSELECT * FROM active_users");
  });

  it("keeps update assignments with the UPDATE statement", () => {
    const sql = "UPDATE users\nSET name = 'a'\nWHERE id = 1\nSELECT * FROM users;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "name"));
    expect(range?.sql.trim()).toBe("UPDATE users\nSET name = 'a'\nWHERE id = 1");
  });

  it("keeps StarRocks asynchronous materialized-view clauses in the CREATE statement", () => {
    const createSql = `CREATE MATERIALIZED VIEW mv_monthly_events
PARTITION BY date_trunc('month', event_time)
DISTRIBUTED BY RANDOM BUCKETS 1
REFRESH ASYNC
AS
SELECT
  id,
  event_time,
  amount
FROM base_events`;
    const sql = `${createSql}\nREFRESH MATERIALIZED VIEW mv_monthly_events;`;

    for (const marker of ["CREATE", "PARTITION", "DISTRIBUTED", "REFRESH ASYNC", "SELECT", "base_events"]) {
      expect(statementRangeAtCursor(sql, indexOf(sql, marker), "starrocks")?.sql.trim()).toBe(createSql);
    }
    expect(statementRangeAtCursor(sql, indexOf(sql, "REFRESH MATERIALIZED"), "starrocks")?.sql.trim()).toBe("REFRESH MATERIALIZED VIEW mv_monthly_events");
    expect(rangeSqlTexts(executableStatementRanges(sql, "starrocks"))).toEqual([createSql, "REFRESH MATERIALIZED VIEW mv_monthly_events"]);
  });

  it("keeps StarRocks scheduled materialized-view clauses in the CREATE statement", () => {
    const sql = `CREATE MATERIALIZED VIEW mv_daily_events
REFRESH SCHEDULE EVERY (INTERVAL 1 DAY)
AS
SELECT id FROM base_events`;

    expect(statementRangeAtCursor(sql, indexOf(sql, "REFRESH"), "starrocks")?.sql.trim()).toBe(sql);
    expect(statementRangeAtCursor(sql, indexOf(sql, "SELECT"), "starrocks")?.sql.trim()).toBe(sql);
    expect(rangeSqlTexts(executableStatementRanges(sql, "starrocks"))).toEqual([sql]);
  });

  it("keeps StarRocks manual materialized-view refresh in the CREATE statement", () => {
    const sql = `CREATE MATERIALIZED VIEW mv_manual_events
REFRESH MANUAL
AS
SELECT id FROM base_events`;

    expect(statementRangeAtCursor(sql, indexOf(sql, "REFRESH"), "starrocks")?.sql.trim()).toBe(sql);
    expect(statementRangeAtCursor(sql, indexOf(sql, "SELECT"), "starrocks")?.sql.trim()).toBe(sql);
    expect(rangeSqlTexts(executableStatementRanges(sql, "starrocks"))).toEqual([sql]);
  });

  it("keeps StarRocks deferred and immediate refresh modifiers with async on the next line", () => {
    const deferredSql = `CREATE MATERIALIZED VIEW mv_deferred_events
REFRESH DEFERRED ASYNC
AS
SELECT id FROM base_events`;
    const immediateSql = `CREATE MATERIALIZED VIEW mv_immediate_events
REFRESH IMMEDIATE
ASYNC
AS
SELECT id FROM base_events`;

    expect(statementRangeAtCursor(deferredSql, indexOf(deferredSql, "REFRESH"), "starrocks")?.sql.trim()).toBe(deferredSql);
    expect(statementRangeAtCursor(deferredSql, indexOf(deferredSql, "SELECT"), "starrocks")?.sql.trim()).toBe(deferredSql);
    expect(statementRangeAtCursor(immediateSql, indexOf(immediateSql, "REFRESH"), "starrocks")?.sql.trim()).toBe(immediateSql);
    expect(statementRangeAtCursor(immediateSql, indexOf(immediateSql, "ASYNC"), "starrocks")?.sql.trim()).toBe(immediateSql);
    expect(rangeSqlTexts(executableStatementRanges(deferredSql, "starrocks"))).toEqual([deferredSql]);
    expect(rangeSqlTexts(executableStatementRanges(immediateSql, "starrocks"))).toEqual([immediateSql]);
  });

  it("keeps MySQL ALTER TABLE column comments with the column definition", () => {
    const sql =
      "ALTER TABLE `yb_course_order`\n  ADD COLUMN `audit_status` tinyint(4) DEFAULT NULL\n    COMMENT '审核状态：0-待审核，1-已通过，2-已拒绝',\n  ADD COLUMN `close_reason` varchar(30) DEFAULT NULL\n    COMMENT '关闭原因：timeout-超时关闭，cancel-取消关闭，refund-退款关闭',\n  ADD COLUMN `paid_completion_time` datetime DEFAULT NULL\n    COMMENT '订单完成支付(付清)时间 首次全额支付完成时记录，全部退款后不重置';";

    expect(statementRangeAtCursor(sql, indexOf(sql, "ALTER"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "close_reason"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL CREATE TABLE options with table comments", () => {
    const sql = `CREATE TABLE test_1 (
  id bigint NOT NULL AUTO_INCREMENT COMMENT '主键id',
  deleted tinyint NOT NULL DEFAULT 0 COMMENT '删除标志(0:有效 1：无效)',
  locked tinyint NOT NULL DEFAULT 0 COMMENT '是否锁定(0.否,1.是)',
  version int NOT NULL DEFAULT 0 COMMENT '版本号',
  creatorId bigint DEFAULT NULL COMMENT '创建人ID',
  createBy varchar(100) DEFAULT NULL COMMENT '创建人名称',
  createdTime timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updaterId bigint DEFAULT NULL COMMENT '修改人ID',
  updatedBy varchar(100) DEFAULT NULL COMMENT '修改人名称',
  updatedTime timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '最后更新时间',
  PRIMARY KEY (id)
)
ENGINE = INNODB,
CHARACTER SET utf8mb4,
COLLATE utf8mb4_general_ci,
COMMENT = '测试';`;

    expect(statementRangeAtCursor(sql, indexOf(sql, "CREATE"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "COMMENT ="), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
    expect(statementRangeAtCursor(sql, indexOf(sql, "COMMENT ="))?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL CREATE TABLE comments without equals as table options", () => {
    const sql = "CREATE TABLE test_2 (\n  id bigint NOT NULL\n)\nCOMMENT '测试';";

    expect(statementRangeAtCursor(sql, indexOf(sql, "COMMENT"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
    expect(statementRangeAtCursor(sql, indexOf(sql, "COMMENT"))?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([sql.slice(0, -1)]);
  });

  it("does not merge standard COMMENT ON statements into preceding CREATE TABLE statements", () => {
    const sql = "CREATE TABLE users (id int)\nCOMMENT ON TABLE users IS 'Users';";

    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual(["CREATE TABLE users (id int)", "COMMENT ON TABLE users IS 'Users'"]);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual(["CREATE TABLE users (id int)", "COMMENT ON TABLE users IS 'Users'"]);
  });

  it("keeps a line-start comment column inside a select projection", () => {
    const sql = "SELECT\n  id,\n  comment,\n  created_at\nFROM project_info\nWHERE deleted = 0;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "comment"))?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps SQL Server table hints broken onto their own line with the host statement (#10098)", () => {
    const sql = "SELECT u.id\nFROM users u\nWITH (NOLOCK)\nWHERE u.id = 1\nSELECT 2;";
    const expected = "SELECT u.id\nFROM users u\nWITH (NOLOCK)\nWHERE u.id = 1";

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([expected, "SELECT 2"]);
    expect(statementRangeAtCursor(sql, indexOf(sql, "NOLOCK"), "sqlserver")?.sql.trim()).toBe(expected);
    expect(statementRangeAtCursor(sql, indexOf(sql, "WHERE"), "sqlserver")?.sql.trim()).toBe(expected);
  });

  it("keeps JOIN table hints broken onto their own line with the host statement", () => {
    const sql = "SELECT *\nFROM a\nWITH (NOLOCK)\nJOIN b\nWITH (NOLOCK) ON a.id = b.id\nSELECT 2;";
    const expected = "SELECT *\nFROM a\nWITH (NOLOCK)\nJOIN b\nWITH (NOLOCK) ON a.id = b.id";

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([expected, "SELECT 2"]);
  });

  it("keeps INSERT table hints broken onto their own line with the INSERT", () => {
    const sql = "INSERT INTO t\nWITH (TABLOCK) (id)\nVALUES (1)\nSELECT 2;";
    // INSERT ... SELECT keeps the source SELECT attached; the table-hint WITH
    // must not open a soft statement of its own inside the INSERT.
    const expected = "INSERT INTO t\nWITH (TABLOCK) (id)\nVALUES (1)\nSELECT 2";

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([expected]);
    expect(statementRangeAtCursor(sql, indexOf(sql, "TABLOCK"), "sqlserver")?.sql.trim()).toBe(expected);
  });

  it("still treats a line-start CTE WITH as a soft statement start", () => {
    const sql = "SELECT 1\nWITH x AS (SELECT 2)\nSELECT * FROM x\nSELECT 3;";

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual(["SELECT 1", "WITH x AS (SELECT 2)\nSELECT * FROM x", "SELECT 3"]);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual(["SELECT 1", "WITH x AS (SELECT 2)\nSELECT * FROM x", "SELECT 3"]);
  });

  it("still treats WITH RECURSIVE as a soft statement start", () => {
    const sql = "SELECT 1\nWITH RECURSIVE t AS (SELECT 2)\nSELECT * FROM t;";

    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual(["SELECT 1", "WITH RECURSIVE t AS (SELECT 2)\nSELECT * FROM t"]);
  });

  it("keeps MySQL ALTER TABLE drop column clauses with the statement", () => {
    const sql = "ALTER TABLE t\n  DROP COLUMN a,\n  DROP COLUMN b;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "ALTER"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "DROP COLUMN b"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL ALTER TABLE alter column clauses with the statement", () => {
    const sql = "ALTER TABLE t\n  ALTER COLUMN name SET NOT NULL;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "ALTER"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "ALTER COLUMN"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL ALTER TABLE truncate partition clauses with the statement", () => {
    const sql = "ALTER TABLE ems.r_r_curve_e_hour\nTRUNCATE PARTITION p202602, p202603, p202604, p202605, p202606;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "ALTER"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "TRUNCATE"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL truncate partition clauses when comments separate ALTER TABLE", () => {
    const sql = "ALTER /* online ddl */ TABLE t\nTRUNCATE PARTITION p0;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "TRUNCATE"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL truncate partition clauses when comments precede PARTITION", () => {
    const sql = "ALTER TABLE t\nTRUNCATE /* keep */ PARTITION p0;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "TRUNCATE"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it.each(['ALTER TABLE demo.target_table\nREPLACE WITH TABLE staging_table\nPROPERTIES ("swap" = "true");', "ALTER TABLE demo.target_table\nREPLACE WITH TABLE staging_table;", "ALTER TABLE t\nREPLACE PARTITION (p1) WITH TEMPORARY PARTITION (tp1);"])(
    "keeps Doris ALTER TABLE replace clauses with the statement: %s",
    (ddl) => {
      const sql = `SELECT 1;\n${ddl}\nSELECT 2;`;

      expect(statementRangeAtCursor(sql, indexOf(sql, "REPLACE"), "doris")?.sql.trim()).toBe(ddl.slice(0, -1));
      expect(rangeSqlTexts(executableStatementRanges(sql, "doris"))).toEqual(["SELECT 1", ddl.slice(0, -1), "SELECT 2"]);
    },
  );

  it("keeps StarRocks ALTER TABLE replace partition clauses with the statement", () => {
    const sql = "ALTER TABLE t\nREPLACE PARTITION (p1) WITH TEMPORARY PARTITION (tp1);";

    expect(rangeSqlTexts(executableStatementRanges(sql, "starrocks"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps REPLACE INTO separate from a preceding Doris alter statement", () => {
    const sql = "ALTER TABLE t ADD COLUMN c INT\nREPLACE INTO t VALUES (1);";

    expect(rangeSqlTexts(executableStatementRanges(sql, "doris"))).toEqual(["ALTER TABLE t ADD COLUMN c INT", "REPLACE INTO t VALUES (1)"]);
  });

  it("keeps standalone truncate table statements separate from preceding alter statements", () => {
    const sql = "ALTER TABLE events ADD COLUMN source varchar(100)\nTRUNCATE TABLE events;";

    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["ALTER TABLE events ADD COLUMN source varchar(100)", "TRUNCATE TABLE events"]);
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual(["ALTER TABLE events ADD COLUMN source varchar(100)", "TRUNCATE TABLE events"]);
  });

  it("keeps issue #4045 ClickHouse ALTER TABLE UPDATE mutation together", () => {
    const sql = `ALTER TABLE m2_db.history_data5
UPDATE value = 14.06
WHERE uuid IN (
    SELECT uuid
    FROM m2_db.pt_uuid_mapping
    WHERE point_id = 'TEST_Location_1_L2_METER_2_AE_DIFF_H'
)
AND ts = toDateTime('2026-07-15 12:00:00');`;

    expect(statementRangeAtCursor(sql, indexOf(sql, "ALTER"), "clickhouse")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "UPDATE"), "clickhouse")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "clickhouse"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps a simple ClickHouse ALTER TABLE UPDATE mutation together", () => {
    const sql = "ALTER TABLE `events` ON CLUSTER 'analytics'\nUPDATE value = 1\nWHERE id = 42;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "UPDATE"), "clickhouse")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "clickhouse"))).toEqual([sql.slice(0, -1)]);
  });

  it("separates statements after a ClickHouse ALTER TABLE UPDATE mutation", () => {
    const mutation = "ALTER TABLE events\nUPDATE value = 1\nWHERE id = 42";
    const sql = `${mutation};\nSELECT * FROM events;\nUPDATE audit SET processed = 1;`;

    expect(rangeSqlTexts(executableStatementRanges(sql, "clickhouse"))).toEqual([mutation, "SELECT * FROM events", "UPDATE audit SET processed = 1"]);
  });

  it("does not merge independent UPDATE statements into other ALTER statements", () => {
    const otherDatabaseSql = "ALTER TABLE events\nUPDATE audit SET processed = 1;";
    const clickHouseSql = "ALTER TABLE events ADD COLUMN source String\nUPDATE audit SET processed = 1;";

    expect(rangeSqlTexts(executableStatementRanges(otherDatabaseSql, "postgres"))).toEqual(["ALTER TABLE events", "UPDATE audit SET processed = 1"]);
    expect(rangeSqlTexts(executableStatementRanges(otherDatabaseSql, "mysql"))).toEqual(["ALTER TABLE events", "UPDATE audit SET processed = 1"]);
    expect(rangeSqlTexts(executableStatementRanges(clickHouseSql, "clickhouse"))).toEqual(["ALTER TABLE events ADD COLUMN source String", "UPDATE audit SET processed = 1"]);
  });

  it("keeps insert-select with the INSERT statement", () => {
    const sql = "INSERT INTO archived_users (id, name)\nSELECT id, name FROM users\nUPDATE users SET archived = 1;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "archived_users"));
    expect(range?.sql.trim()).toBe("INSERT INTO archived_users (id, name)\nSELECT id, name FROM users");
  });

  it("keeps explain target SQL with the EXPLAIN statement", () => {
    const sql = "EXPLAIN\nSELECT * FROM users\nSELECT * FROM logs;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"));
    expect(range?.sql.trim()).toBe("EXPLAIN\nSELECT * FROM users");
  });

  it("keeps issue #3567 EXPLAIN options and CTE target as one statement", () => {
    const sql = "explain (analyze,buffers)\nwith tmp as(select* from test.tt)\nselect * from tmp;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "explain"), "postgres")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "select * from tmp"), "postgres")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual([sql.slice(0, -1)]);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps EXPLAIN ANALYZE with a CTE main query as one statement", () => {
    const sql = "explain analyze\nwith tmp as (select 1)\nselect * from tmp;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "explain"), "postgres")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps a plain EXPLAIN CTE target as one statement without merging later queries", () => {
    const sql = "EXPLAIN\nWITH tmp AS (SELECT 1)\nSELECT * FROM tmp\nSELECT * FROM logs;";
    const expected = "EXPLAIN\nWITH tmp AS (SELECT 1)\nSELECT * FROM tmp";

    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"))?.sql.trim()).toBe(expected);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([expected, "SELECT * FROM logs"]);
  });

  it("does not merge a query after an inline EXPLAIN options CTE statement", () => {
    const sql = "EXPLAIN (ANALYZE) WITH tmp AS (SELECT 1)\nSELECT * FROM tmp\nSELECT 2;";
    const expected = "EXPLAIN (ANALYZE) WITH tmp AS (SELECT 1)\nSELECT * FROM tmp";

    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "postgres")?.sql.trim()).toBe(expected);
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual([expected, "SELECT 2"]);
  });

  it("does not merge a query after an inline EXPLAIN statement without semicolons (#12811)", () => {
    const sql = "SELECT 1\nEXPLAIN SELECT 2\nSELECT 3";
    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "postgres")?.sql.trim()).toBe("EXPLAIN SELECT 2");
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual(["SELECT 1", "EXPLAIN SELECT 2", "SELECT 3"]);
  });

  it("does not merge a query after an inline EXPLAIN ANALYZE statement (#12811)", () => {
    const sql = "SELECT 1\nEXPLAIN ANALYZE SELECT 2\nSELECT 3";
    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "postgres")?.sql.trim()).toBe("EXPLAIN ANALYZE SELECT 2");
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual(["SELECT 1", "EXPLAIN ANALYZE SELECT 2", "SELECT 3"]);
  });

  it("does not merge a query after an inline EXPLAIN with parenthesized options (#12811)", () => {
    const sql = "EXPLAIN (ANALYZE, BUFFERS) SELECT 1\nSELECT 2";
    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "postgres")?.sql.trim()).toBe("EXPLAIN (ANALYZE, BUFFERS) SELECT 1");
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual(["EXPLAIN (ANALYZE, BUFFERS) SELECT 1", "SELECT 2"]);
  });

  it("does not merge a query after MySQL EXPLAIN with options", () => {
    const sql = "EXPLAIN FORMAT = JSON SELECT 1\nSELECT 2";
    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "mysql")?.sql.trim()).toBe("EXPLAIN FORMAT = JSON SELECT 1");
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["EXPLAIN FORMAT = JSON SELECT 1", "SELECT 2"]);
  });

  it("does not merge a query after a plain MySQL EXPLAIN table statement", () => {
    const sql = "EXPLAIN users\nSELECT * FROM users;";
    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "mysql")?.sql.trim()).toBe("EXPLAIN users");
    expect(statementRangeAtCursor(sql, indexOf(sql, "SELECT"), "mysql")?.sql.trim()).toBe("SELECT * FROM users");
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["EXPLAIN users", "SELECT * FROM users"]);
  });

  it("does not merge a query after an EXPLAIN UPDATE statement", () => {
    const sql = "EXPLAIN UPDATE test_orders a\nJOIN test_users b ON a.id=b.id\nSET a.name = '张三'\nWHERE b.id > 10\nSELECT 1";
    const expectedExplain = "EXPLAIN UPDATE test_orders a\nJOIN test_users b ON a.id=b.id\nSET a.name = '张三'\nWHERE b.id > 10";
    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "mysql")?.sql.trim()).toBe(expectedExplain);
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([expectedExplain, "SELECT 1"]);
  });

  it("keeps EXPLAIN options CTE UPDATE assignments as one statement", () => {
    const sql = "EXPLAIN (ANALYZE)\nWITH tmp AS (SELECT 1)\nUPDATE t\nSET x = 1;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "SET"), "postgres")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps CTE INSERT ... SELECT with the WITH statement", () => {
    const sql = "WITH tmp AS (SELECT 1)\nINSERT INTO t (id)\nSELECT * FROM tmp;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "INSERT"))?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([sql.slice(0, -1)]);
  });

  it("does not merge a query after a CTE INSERT ... SELECT statement", () => {
    const sql = "WITH tmp AS (SELECT 1)\nINSERT INTO t (id)\nSELECT * FROM tmp\nSELECT 2;";
    const expected = "WITH tmp AS (SELECT 1)\nINSERT INTO t (id)\nSELECT * FROM tmp";

    expect(statementRangeAtCursor(sql, indexOf(sql, "INSERT"))?.sql.trim()).toBe(expected);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([expected, "SELECT 2"]);
  });

  it("does not merge a query after an INSERT with a CTE source query", () => {
    const sql = "INSERT INTO t (id)\nWITH tmp AS (SELECT 1)\nSELECT * FROM tmp\nSELECT 2;";
    const expected = "INSERT INTO t (id)\nWITH tmp AS (SELECT 1)\nSELECT * FROM tmp";

    expect(statementRangeAtCursor(sql, indexOf(sql, "INSERT"))?.sql.trim()).toBe(expected);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual([expected, "SELECT 2"]);
  });

  it("skips block comments inside EXPLAIN options when resolving the target", () => {
    const sql = "EXPLAIN (ANALYZE /* ) */) UPDATE t\nSET x = 1;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "SET"), "postgres")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual([sql.slice(0, -1)]);
  });

  it("recovers later statements from an unclosed EXPLAIN option list", () => {
    const sql = "EXPLAIN (ANALYZE\nSELECT 1\nSELECT 2;";
    const explainSql = "EXPLAIN (ANALYZE\nSELECT 1";

    expect(statementRangeAtCursor(sql, indexOf(sql, "EXPLAIN"), "postgres")?.sql.trim()).toBe(explainSql);
    expect(statementRangeAtCursor(sql, indexOf(sql, "SELECT 2"), "postgres")?.sql.trim()).toBe("SELECT 2");
    expect(rangeSqlTexts(executableStatementRanges(sql, "postgres"))).toEqual([explainSql, "SELECT 2"]);
  });

  it("keeps cursor execution recovery after an unclosed PostgreSQL EXPLAIN with UNION", () => {
    const sql = "EXPLAIN (FORMAT JSON\nSELECT 1\nUNION\nSELECT 2\nSELECT 3";
    const cursor = sql.indexOf("SELECT 2");
    expect(currentExecutableStatementRange(sql, cursor, "postgres")?.sql).toBe("SELECT 2");
  });

  it("does not treat a DESCRIBE subquery paren as EXPLAIN options", () => {
    const sql = "DESCRIBE (SELECT 1)\nSELECT 2;";

    expect(statementRangeAtCursor(sql, indexOf(sql, "DESCRIBE"), "clickhouse")?.sql.trim()).toBe("DESCRIBE (SELECT 1)");
    expect(rangeSqlTexts(executableStatementRanges(sql, "clickhouse"))).toEqual(["DESCRIBE (SELECT 1)", "SELECT 2"]);
    expect(rangeSqlTexts(executableStatementRanges(sql))).toEqual(["DESCRIBE (SELECT 1)", "SELECT 2"]);
  });

  it("keeps MySQL DESC UPDATE joins as one statement", () => {
    const sql = "desc update  test_orders a\njoin test_users b\non a.id=b.id \nset a.name = '张三'\nwhere b.id > 10;";
    expect(statementRangeAtCursor(sql, indexOf(sql, "desc"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(statementRangeAtCursor(sql, indexOf(sql, "set"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL EXPLAIN UPDATE assignments as one statement", () => {
    const sql = "EXPLAIN UPDATE test_orders a\nJOIN test_users b ON a.id=b.id\nSET a.name = '张三'\nWHERE b.id > 10;";
    expect(statementRangeAtCursor(sql, indexOf(sql, "SET"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps MySQL REPLACE function calls inside UPDATE assignments", () => {
    const sql = `UPDATE ecm_archive_prepare_pool
SET
  request_json =
    REPLACE(
      request_json,
      '"paperFlag":null',
      '"paperFlag":false'
    ),
  process_flag = 0
WHERE request_json LIKE '%"paperFlag":null%';`;

    expect(statementRangeAtCursor(sql, indexOf(sql, "REPLACE"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
  });

  it("keeps a line-start MySQL TRUNCATE function inside a SELECT projection", () => {
    const sql = `SELECT
  order_id,
  TRUNCATE(amount, 2) AS rounded_amount
FROM orders;`;

    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql.slice(0, -1)]);
    expect(currentExecutableStatementRange(sql, indexOf(sql, "TRUNCATE"), "mysql")?.sql.trim()).toBe(sql.slice(0, -1));
  });

  it("keeps standalone TRUNCATE TABLE statements separate", () => {
    const sql = "SELECT 1;\nTRUNCATE TABLE t;";

    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["SELECT 1", "TRUNCATE TABLE t"]);
  });

  it("does not merge a plain MySQL DESC table statement with the next query", () => {
    const sql = "DESC users\nSELECT * FROM users;";
    expect(statementRangeAtCursor(sql, indexOf(sql, "DESC"), "mysql")?.sql.trim()).toBe("DESC users");
    expect(statementRangeAtCursor(sql, indexOf(sql, "SELECT"), "mysql")?.sql.trim()).toBe("SELECT * FROM users");
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["DESC users", "SELECT * FROM users"]);
  });

  it("does not include comments between soft statement blocks", () => {
    const sql = "SELECT 1\n-- explain the next query\n/* still next query notes */\nSELECT 2;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "1"));
    expect(range?.sql.trim()).toBe("SELECT 1");
  });

  it("detects a soft statement start after a leading block comment on the same line", () => {
    const sql = "SELECT 1\n/* next */ SELECT 2;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "2"));
    expect(range?.sql.trim()).toBe("SELECT 2");
  });

  it("uses database-specific soft statement keywords", () => {
    const sql = "SELECT 1\nDO $$ BEGIN RAISE NOTICE 'x'; END $$;";
    expect(statementRangeAtCursor(sql, indexOf(sql, "1"))?.sql.trim()).toBe("SELECT 1\nDO $$ BEGIN RAISE NOTICE 'x'; END $$");
    expect(statementRangeAtCursor(sql, indexOf(sql, "1"), "postgres")?.sql.trim()).toBe("SELECT 1");
    expect(statementRangeAtCursor(sql, indexOf(sql, "DO"), "postgres")?.sql.trim()).toBe("DO $$ BEGIN RAISE NOTICE 'x'; END $$");
  });

  it("returns null when the cursor is on a blank line", () => {
    const sql = "SELECT 1;\n\nSELECT 2;";
    const blankLinePos = sql.indexOf("\n") + 1;
    expect(statementRangeAtCursor(sql, blankLinePos)).toBeNull();
  });

  it("returns null for an empty document", () => {
    expect(statementRangeAtCursor("", 0)).toBeNull();
  });

  it("does not treat comment semicolons as delimiters", () => {
    const sql = "SELECT 1; -- drop; this\nSELECT 2;";
    const pos = indexOf(sql, "2");
    expect(statementRangeAtCursor(sql, pos)?.sql.trim()).toBe("SELECT 2");
  });

  it("exposes offsets aligned to the statement body", () => {
    const sql = "  SELECT 1;\nSELECT 2;";
    const range = statementRangeAtCursor(sql, indexOf(sql, "1"));
    expect(range?.from).toBe(2);
    expect(range?.sql).toBe("SELECT 1");
  });

  it("resolves MySQL delimiter command lines to the nearest executable statement", () => {
    const sql = "select COUNT(1) FROM your_table;\ndelimiter ;;\nselect COUNT(1) FROM your_table;\n\n;;\ndelimiter ;";
    expect(statementRangeAtCursor(sql, indexOf(sql, "COUNT", 2), "mysql")?.sql.trim()).toBe("select COUNT(1) FROM your_table;");
    // A caret on a leading `delimiter ;;` line targets the statement it introduces.
    expect(statementRangeAtCursor(sql, indexOf(sql, "delimiter"), "mysql")?.sql.trim()).toBe("select COUNT(1) FROM your_table;");
    // A trailing `delimiter ;` has nothing after it, so it targets the statement above.
    expect(statementRangeAtCursor(sql, indexOf(sql, "delimiter", 2), "mysql")?.sql.trim()).toBe("select COUNT(1) FROM your_table;");
  });

  it("targets the surrounding MySQL statements for delimiter lines in a routine script", () => {
    const routine = mysqlDelimitedRoutineFixture.slice(mysqlDelimitedRoutineFixture.indexOf("CREATE PROCEDURE"), mysqlDelimitedRoutineFixture.indexOf(" //\nDELIMITER"));
    expect(statementRangeAtCursor(mysqlDelimitedRoutineFixture, indexOf(mysqlDelimitedRoutineFixture, "DELIMITER"), "mysql")?.sql.trim()).toBe(routine);
    expect(statementRangeAtCursor(mysqlDelimitedRoutineFixture, indexOf(mysqlDelimitedRoutineFixture, "DELIMITER", 2), "mysql")?.sql.trim()).toBe("CALL sp_insert_random_users(100)");
  });

  it("returns null for a MySQL script made only of delimiter commands", () => {
    expect(statementRangeAtCursor("delimiter //\n", 0, "mysql")).toBeNull();
  });

  it("returns the full MySQL routine block for cursors inside nested statements", () => {
    const range = statementRangeAtCursor(mysqlRoutineFixture, indexOf(mysqlRoutineFixture, "ok"), "mysql");
    expect(range?.sql.trim()).toBe(mysqlRoutineFixture.slice(0, mysqlRoutineFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim());
  });

  it("returns null on SQL Server GO batch delimiter lines", () => {
    const sql = "SELECT 1\nGO\nSELECT 2";
    expect(statementRangeAtCursor(sql, indexOf(sql, "GO"), "sqlserver")).toBeNull();
  });

  it("returns the current SQL Server batch around GO delimiters", () => {
    const sql = "SELECT 1\nGO\nSELECT 2\nGO\nSELECT 3";
    expect(statementRangeAtCursor(sql, indexOf(sql, "1"), "sqlserver")?.sql.trim()).toBe("SELECT 1");
    expect(statementRangeAtCursor(sql, indexOf(sql, "2"), "sqlserver")?.sql.trim()).toBe("SELECT 2");
    expect(statementRangeAtCursor(sql, indexOf(sql, "3"), "sqlserver")?.sql.trim()).toBe("SELECT 3");
  });

  it("returns the full Oracle PL/SQL block for cursors inside nested statements", () => {
    const range = statementRangeAtCursor(oraclePlSqlFixture, indexOf(oraclePlSqlFixture, "ORDERS_10K", 2), "oracle");
    expect(range?.sql.trim()).toBe(oraclePlSqlFixture.slice(0, oraclePlSqlFixture.indexOf("\n/")));
  });

  it("returns the full issue #2405 Oracle PL/SQL block for cursors inside the block", () => {
    for (const cursor of [indexOf(oracleIssue2405PlSql, "PRE_TRD_DATE"), indexOf(oracleIssue2405PlSql, "SELECT 1 + 2"), indexOf(oracleIssue2405PlSql, "END;")]) {
      expect(statementRangeAtCursor(oracleIssue2405PlSql, cursor, "oracle")?.sql.trim()).toBe(oracleIssue2405PlSql);
    }
  });

  it("returns the full GaussDB procedure for cursors after a nested block", () => {
    const outerNull = indexOf(gaussDbNestedProcedure, "NULL;", 2);
    expect(statementRangeAtCursor(gaussDbNestedProcedure, outerNull, "gaussdb")?.sql.trim()).toBe(gaussDbNestedProcedure);
  });

  it("returns only the issue #4573 GaussDB procedure for a gutter cursor", () => {
    const expected = gaussDbIssue4573Script.slice(0, gaussDbIssue4573Script.indexOf("\n\nSELECT 1"));
    expect(statementRangeAtCursor(gaussDbIssue4573Script, indexOf(gaussDbIssue4573Script, "count(*)"), "gaussdb")?.sql.trim()).toBe(expected);
  });

  it("keeps a GaussDB MERGE with a recursive USING query together", () => {
    for (const needle of ["MERGE INTO", "WITH RECURSIVE", "WHEN NOT MATCHED", "VALUES (b.userid)"]) {
      expect(statementRangeAtCursor(gaussDbMergeWithRecursiveUsing, indexOf(gaussDbMergeWithRecursiveUsing, needle), "gaussdb")?.sql.trim()).toBe(gaussDbMergeWithRecursiveUsing.slice(0, -1));
    }
  });

  it("keeps an Oracle MERGE together when each action starts its own line (#9516)", () => {
    const merge = `MERGE INTO bom_template t USING (SELECT id, no FROM stage_bom) s ON (t.id = s.id)
WHEN MATCHED THEN
UPDATE SET
  t.no = s.no
WHERE
  t.no IS NULL
WHEN NOT MATCHED THEN
INSERT (id, no)
VALUES (s.id, s.no)`;
    for (const needle of ["MERGE INTO", "UPDATE SET", "WHERE", "INSERT (id, no)", "VALUES (s.id, s.no)"]) {
      expect(statementRangeAtCursor(merge, indexOf(merge, needle), "oracle")?.sql.trim()).toBe(merge);
    }
    expect(rangeSqlTexts(executableStatementRanges(merge, "oracle"))).toEqual([merge]);
  });

  it("keeps an Oracle MERGE action with a condition before THEN together (#18048)", () => {
    for (const action of ["UPDATE SET price = np.price, updated_at = np.updated_at", "UPDATE\nSET price = np.price, updated_at = np.updated_at"]) {
      const merge = `MERGE INTO products p USING new_products np ON p.product_id = np.product_id
WHEN MATCHED AND np.price > p.price THEN
${action}
WHERE np.version = p.version
      AND np.tenant_id = p.tenant_id
WHEN NOT MATCHED THEN
INSERT (product_id, product_name, price)
VALUES (np.product_id, np.product_name, np.price)`;
      for (const needle of ["MERGE INTO", "UPDATE", "WHERE np.version", "INSERT (", "VALUES ("]) {
        expect(statementRangeAtCursor(merge, indexOf(merge, needle), "oracle")?.sql.trim()).toBe(merge);
      }
      expect(rangeSqlTexts(executableStatementRanges(merge, "oracle"))).toEqual([merge]);
    }
  });

  it("keeps an Oracle MERGE delete action that starts its own line together", () => {
    const merge = `MERGE INTO bom_template t USING (SELECT id FROM stage_bom) s ON (t.id = s.id)
WHEN MATCHED THEN
DELETE WHERE t.no IS NULL`;
    expect(rangeSqlTexts(executableStatementRanges(merge, "oracle"))).toEqual([merge]);
  });

  it("keeps an Oracle MERGE together when the UPDATE action's SET starts its own line", () => {
    const merge = `MERGE INTO bom_template t USING (SELECT id, no FROM stage_bom) s ON (t.id = s.id)
WHEN MATCHED THEN
UPDATE
SET t.no = s.no`;
    const update = "UPDATE bom_template\nSET no = 'x'";
    expect(rangeSqlTexts(executableStatementRanges(merge, "oracle"))).toEqual([merge]);
    expect(rangeSqlTexts(executableStatementRanges(`${merge};\n\n${update};`, "oracle"))).toEqual([merge, update]);
  });

  it("still splits a standalone UPDATE that follows a terminated MERGE", () => {
    const merge = "MERGE INTO bom_template t USING (SELECT id FROM stage_bom) s ON (t.id = s.id)\nWHEN MATCHED THEN UPDATE SET t.no = s.no";
    const update = "UPDATE bom_template SET no = 'x'";
    expect(rangeSqlTexts(executableStatementRanges(`${merge};\n\n${update};`, "oracle"))).toEqual([merge, update]);
  });

  it("returns the full SAP HANA DO block for cursors inside nested statements", () => {
    const range = statementRangeAtCursor(sapHanaDoBlockFixture, indexOf(sapHanaDoBlockFixture, "Result"), "saphana");

    expect(range?.sql.trim()).toBe(sapHanaDoBlockFixture.slice(0, sapHanaDoBlockFixture.indexOf("\nSELECT 2")));
  });

  it("returns the full Firebird trigger definition for cursors inside the body (#12407)", () => {
    const trigger = `CREATE OR ALTER TRIGGER "WL_FYD_TP_AU" FOR "WL_FYD" ACTIVE
AFTER UPDATE
as
begin
  /* Trigger text */
  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN
  BEGIN
    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;
  END
end;`;
    const sql = `${trigger}\nSELECT 2 FROM RDB$DATABASE;`;
    const range = statementRangeAtCursor(sql, indexOf(sql, "UPDATE WL_FYD"), "firebird");

    expect(range?.sql.trim()).toBe(trigger);
  });
});

describe("executableStatementRanges", () => {
  it("keeps SELECT after an IRIS Contains operator separate with separator %j", () => {
    for (const separator of ["\n\n", ";\n", "; "]) {
      const first = "select * from oec_order_adminstatus where STAT_Code [ '123'";
      const second = "select top 10 * from Ens_HOSDocument";
      const sql = first + separator + second;

      expect(rangeSqlTexts(executableStatementRanges(sql, "iris"))).toEqual([first, second]);
      expect(currentExecutableStatementRange(sql, sql.indexOf(second) + 7, "iris")?.sql).toBe(second);
    }
  });

  it("keeps SQL Server bracket identifiers containing semicolons quoted", () => {
    const sql = "SELECT [name;part] FROM [table;part]; SELECT 2;";
    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual(["SELECT [name;part] FROM [table;part]", "SELECT 2"]);
  });

  it("keeps %s half-open range partitions from swallowing the next statement", () => {
    for (const databaseType of ["doris", "starrocks"] as const) {
      const first = `CREATE TABLE fixed_partitions_1 (
  sale_date date NULL,
  product_id int NULL
) ENGINE=OLAP
DUPLICATE KEY(sale_date, product_id)
PARTITION BY RANGE(sale_date) (
  PARTITION p_2024_01 VALUES [('2024-02-01'), ('2024-03-01'))
)
DISTRIBUTED BY HASH(product_id) BUCKETS 1`;
      const second = first.replace("fixed_partitions_1", "fixed_partitions_2");

      expect(rangeSqlTexts(executableStatementRanges(`${first};\n\n${second};`, databaseType))).toEqual([first, second]);
    }
  });

  // Issue #11699: MyBatis XML comparison entities (`&gt;=`, `&lt;=`) end with a
  // `;` that must not be read as a statement terminator, otherwise one query is
  // split into fragments, its run buttons multiply, and parameters living in
  // later fragments are lost from the execute dialog.
  it("keeps MyBatis comparison entities from splitting a statement (issue #11699)", () => {
    const sql = ["select * from course_user cu", "where cu.is_delete = 0", "and cu.create_time &gt;= #{param.startDateTime}", "and cu.create_time &lt;= #{param.endDateTime}", "group by cu.dept_id"].join("\n");
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "mysql"))).toEqual([sql]);
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual([sql]);
    expect(hasMultipleExecutionTargets(sql, "mysql")).toBe(false);
    expect(currentExecutableStatementRange(sql, sql.indexOf("group by"), "mysql")?.sql).toBe(sql);
  });

  it("still splits real statements after an entity and after a bitwise AND (issue #11699)", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("SELECT a FROM t WHERE b &gt;= 1;\nSELECT 2;", "mysql"))).toEqual(["SELECT a FROM t WHERE b &gt;= 1", "SELECT 2"]);
    expect(rangeSqlTexts(splitSqlStatementRanges("SELECT a FROM t WHERE a&b;", "mysql"))).toEqual(["SELECT a FROM t WHERE a&b"]);
    expect(rangeSqlTexts(splitSqlStatementRanges("SELECT 'Tom &amp; Jerry';\nSELECT 2;", "mysql"))).toEqual(["SELECT 'Tom &amp; Jerry'", "SELECT 2"]);
    // Numeric refs: MySQL-family dialects (and, in this splitter, Postgres) read a
    // bare `#` as a line comment, so use sqlserver where `#` is an identifier marker.
    expect(rangeSqlTexts(splitSqlStatementRanges("SELECT &#39; AS q;\nSELECT 2;", "sqlserver"))).toEqual(["SELECT &#39; AS q", "SELECT 2"]);
  });

  it("returns statement ranges starting only at statement starts", () => {
    const sql = "SELECT *\nFROM users\nWHERE active = 1;\nSELECT 2;";
    const ranges = executableStatementRanges(sql);
    expect(rangeSqlTexts(ranges)).toEqual(["SELECT *\nFROM users\nWHERE active = 1", "SELECT 2"]);
    expect(ranges.map((range) => range.from)).toEqual([0, sql.indexOf("SELECT 2")]);
  });

  it("returns Redis executable command lines", () => {
    const sql = "GET user:1\n# comment\n  DEL user:2  \n-- another note\nPING";
    const ranges = executableStatementRanges(sql, "redis");
    expect(rangeSqlTexts(ranges)).toEqual(["GET user:1", "DEL user:2", "PING"]);
    expect(ranges.map((range) => range.from)).toEqual([0, sql.indexOf("DEL"), sql.indexOf("PING")]);
  });

  it("keeps MySQL REPLACE INTO as an executable statement start", () => {
    const sql = "SELECT 1\nREPLACE INTO users (id, name) VALUES (1, 'a');";
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["SELECT 1", "REPLACE INTO users (id, name) VALUES (1, 'a')"]);
  });

  it("returns MongoDB command ranges for newline-separated shell commands", () => {
    const sql = 'use archive\ndb.users.find({ status: "open" })\n  .limit(5)';
    const ranges = executableStatementRanges(sql, "mongodb");

    expect(rangeSqlTexts(ranges)).toEqual(["use archive", 'db.users.find({ status: "open" })\n  .limit(5)']);
    expect(ranges.map((range) => range.from)).toEqual([0, sql.indexOf("db.users.find")]);
  });

  it("does not split executable Oracle PL/SQL ranges at inner statement starts", () => {
    expect(rangeSqlTexts(executableStatementRanges(oraclePlSqlFixture, "oracle"))).toEqual([oraclePlSqlFixture.slice(0, oraclePlSqlFixture.indexOf("\n/")), "SELECT 1"]);
  });

  it("returns the issue #2405 Oracle PL/SQL block as one executable range", () => {
    expect(rangeSqlTexts(executableStatementRanges(oracleIssue2405PlSql, "oracle"))).toEqual([oracleIssue2405PlSql]);
  });

  it("does not split executable MySQL routine ranges at inner statements", () => {
    expect(rangeSqlTexts(executableStatementRanges(mysqlRoutineFixture, "mysql"))).toEqual([mysqlRoutineFixture.slice(0, mysqlRoutineFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim(), "SELECT 2"]);
  });

  it("does not split executable MySQL routine ranges at WHILE and REPEAT endings", () => {
    expect(rangeSqlTexts(executableStatementRanges(mysqlRoutineWithLoopsFixture, "mysql"))).toEqual([mysqlRoutineWithLoopsFixture.slice(0, mysqlRoutineWithLoopsFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim(), "SELECT 2"]);
  });

  it("does not treat a CASE expression ending as the end of a MySQL routine", () => {
    expect(rangeSqlTexts(executableStatementRanges(mysqlRoutineWithCaseExpressionFixture, "mysql"))).toEqual([mysqlRoutineWithCaseExpressionFixture.slice(0, mysqlRoutineWithCaseExpressionFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim(), "SELECT 2"]);
  });

  it("does not split MySQL routine ranges when a CASE branch contains a BEGIN block", () => {
    expect(rangeSqlTexts(executableStatementRanges(mysqlRoutineWithNestedCaseBlockFixture, "mysql"))).toEqual([mysqlRoutineWithNestedCaseBlockFixture.slice(0, mysqlRoutineWithNestedCaseBlockFixture.indexOf("\nSELECT 2;")).replace(/;$/, "").trim(), "SELECT 2"]);
  });

  it("does not expose run targets for statements inside a delimited MySQL routine", () => {
    expect(rangeSqlTexts(executableStatementRanges(mysqlDelimitedRoutineFixture, "mysql"))).toEqual([mysqlDelimitedRoutineFixture.slice(mysqlDelimitedRoutineFixture.indexOf("CREATE PROCEDURE"), mysqlDelimitedRoutineFixture.indexOf(" //\nDELIMITER")), "CALL sp_insert_random_users(100)"]);
  });

  it("does not split executable SAP HANA DO ranges at inner statements", () => {
    expect(rangeSqlTexts(executableStatementRanges(sapHanaDoBlockFixture, "saphana"))).toEqual([sapHanaDoBlockFixture.slice(0, sapHanaDoBlockFixture.indexOf("\nSELECT 2")), "SELECT 2 FROM DUMMY"]);
  });

  it("does not expose run targets for statements inside a Firebird trigger block (#12407)", () => {
    const trigger = `CREATE OR ALTER TRIGGER "WL_FYD_TP_AU" FOR "WL_FYD" ACTIVE
AFTER UPDATE
as
begin
  /* Trigger text */
  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN
  BEGIN
    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;
  END
end;`;
    const sql = `${trigger}\nSELECT 2 FROM RDB$DATABASE;`;

    expect(rangeSqlTexts(executableStatementRanges(sql, "firebird"))).toEqual([trigger, "SELECT 2 FROM RDB$DATABASE"]);
  });

  it("keeps Firebird trigger without trailing semicolon as one executable range (#12407)", () => {
    const trigger = `CREATE OR ALTER TRIGGER "WL_FYD_TP_AU" FOR "WL_FYD" ACTIVE
AFTER UPDATE
as
begin
  /* Trigger text */
  IF ( COALESCE(NEW.QSTPS,0) <> COALESCE(OLD.QSTPS,0) ) THEN
  BEGIN
    UPDATE WL_FYD SET ZT='完成' WHERE ID= NEW.ID;
  END
end`;

    expect(rangeSqlTexts(executableStatementRanges(trigger, "firebird"))).toEqual([trigger]);
  });

  it("returns executable SQL Server batches without GO delimiter lines", () => {
    expect(rangeSqlTexts(executableStatementRanges("SELECT 1\nGO\nSELECT 2;", "sqlserver"))).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it("keeps SQL Server KILL commands independent without semicolons", () => {
    const sql = "EXEC sp_who_lock\nDBCC INPUTBUFFER(580)\nKILL 580";

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual(["EXEC sp_who_lock", "DBCC INPUTBUFFER(580)", "KILL 580"]);
  });
});

describe("currentExecutableStatementRange", () => {
  it("uses the current SQL statement range for multi-line DDL", () => {
    const sql = "ALTER TABLE `yb_course_order`\n  ADD COLUMN `audit_status` tinyint(4) DEFAULT NULL\n    COMMENT '审核状态：0-待审核，1-已通过，2-已拒绝',\n  ADD COLUMN `close_reason` varchar(30) DEFAULT NULL\n    COMMENT '关闭原因：timeout-超时关闭，cancel-取消关闭，refund-退款关闭';\nSELECT 1;";

    expect(currentExecutableStatementRange(sql, indexOf(sql, "close_reason"), "mysql")?.sql.trim()).toBe(sql.slice(0, sql.indexOf(";\nSELECT")));
  });

  it("returns null on blank and pure comment lines", () => {
    const sql = "SELECT 1;\n-- comment\n\nSELECT 2;";

    expect(currentExecutableStatementRange(sql, indexOf(sql, "comment"), "mysql")).toBeNull();
    expect(currentExecutableStatementRange(sql, sql.indexOf("\n\n") + 1, "mysql")).toBeNull();
  });

  it("uses the current Redis command line", () => {
    const sql = "GET user:1\n  DEL user:2\n# comment\n-- note";

    expect(currentExecutableStatementRange(sql, indexOf(sql, "DEL"), "redis")?.sql).toBe("DEL user:2");
    expect(currentExecutableStatementRange(sql, indexOf(sql, "comment"), "redis")).toBeNull();
    expect(currentExecutableStatementRange(sql, indexOf(sql, "note"), "redis")).toBeNull();
  });

  it("uses the current MongoDB command range", () => {
    const sql = 'db.users.find({})\n\ndb.getCollection("audit.logs").countDocuments({})';

    expect(currentExecutableStatementRange(sql, indexOf(sql, "users"), "mongodb")?.sql).toBe("db.users.find({})");
    expect(currentExecutableStatementRange(sql, indexOf(sql, "audit.logs"), "mongodb")?.sql).toBe('db.getCollection("audit.logs").countDocuments({})');
  });
});

describe("fullSqlRange", () => {
  it("returns the trimmed full document", () => {
    const sql = "  SELECT 1;  \n";
    const range = fullSqlRange(sql);
    expect(range?.sql).toBe("SELECT 1;");
  });

  it("returns null for an empty/whitespace document", () => {
    expect(fullSqlRange("   \n  ")).toBeNull();
  });
});

describe("buildExecutionCandidates", () => {
  it("returns a single candidate when only the cursor statement exists", () => {
    const sql = "SELECT 1";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "1"));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("all");
  });

  it("returns current + all in order for multiple statements", () => {
    const sql = "SELECT 1;\nSELECT 2;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "2"));
    expect(candidateKinds(candidates)).toEqual(["cursor", "all"]);
  });

  it("preserves leading optimizer hints in current statement candidates", () => {
    const hintedSql = "/*+ SET(polar_csi.enable_query on) SET(polar_csi.cost_threshold 0)*/\nselect count(1) from xxx";
    const sql = `select 1;\n${hintedSql};`;
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "count"), "postgres");

    expect(candidates[0].sql).toBe(hintedSql);
  });

  it("preserves leading tenant routing hints in current statement candidates", () => {
    const hintedSql = "/*@global:true*/\nSELECT * FROM tenant_table";
    const sql = `SELECT 1;\n${hintedSql};`;
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "tenant_table"), "mysql");

    expect(candidates[0].sql).toBe(hintedSql);
    expect(splitSqlStatementRanges("/*@global:true*/", "mysql")).toEqual([]);
  });

  it("preserves leading ampersand tenant routing hints in current statement candidates", () => {
    const hintedSql = "/*&tenant:mctest*/\nSELECT count(*) FROM tenant_table";
    const sql = `SELECT 1;\n${hintedSql};`;
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "tenant_table"), "mysql");

    expect(candidates[0].sql).toBe(hintedSql);
    expect(splitSqlStatementRanges("/*&tenant:mctest*/", "mysql")).toEqual([]);
  });

  it("preserves only the exact TDSQL proxy directive for the current statement", () => {
    const directedSql = "/*proxy*/ \n\tSHOW PROXY STATUS";
    const sql = `SELECT 1;\n${directedSql};\nSELECT 2;`;
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "STATUS"), "mysql");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe(directedSql);
    expect(executionCandidateForMode(candidates, "all")?.sql).toBe(sql);
    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["SELECT 1", directedSql, "SELECT 2"]);
    expect(splitSqlStatementRanges("/*proxy*/SHOW PROXY STATUS", "mysql")[0]?.sql).toBe("/*proxy*/SHOW PROXY STATUS");
    expect(splitSqlStatementRanges("/* ordinary */\n/*proxy*/SHOW PROXY STATUS", "mysql")[0]?.sql).toBe("/*proxy*/SHOW PROXY STATUS");
    expect(splitSqlStatementRanges("/*proxy*/", "mysql")).toEqual([]);
  });

  it("preserves a same-line TDSQL directive without relying on a keyword allowlist: %s", () => {
    for (const directive of ["/*sets:allsets */", "/*master*/", "/*slave:set_1781591902_7*/", "/*future-route:anywhere*/"]) {
      const directedSql = `${directive} SELECT count(*) FROM tenant_table`;
      const sql = `SELECT 1;\n${directedSql};\nSELECT 2;`;
      const candidates = buildExecutionCandidates(sql, indexOf(sql, "tenant_table"), "mysql");

      expect(executionCandidateForMode(candidates, "current")?.sql).toBe(directedSql);
      expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["SELECT 1", directedSql, "SELECT 2"]);
    }
  });

  it("handles long same-line directive chains without rescanning growing prefixes", () => {
    const prefix = "/**/".repeat(80_000);
    const sql = `${prefix} SELECT 1`;

    expect(splitSqlStatementRanges(sql, "mysql")[0]?.sql).toBe(sql);
  });

  it("does not preserve a generic TDSQL-style directive on a separate line", () => {
    const sql = "/*sets:allsets */\nSELECT count(*) FROM tenant_table";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "tenant_table"), "mysql");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe("SELECT count(*) FROM tenant_table");
  });

  it("does not preserve a same-line TDSQL-style directive for other database types", () => {
    const sql = "/*sets:allsets */ SELECT count(*) FROM tenant_table";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "tenant_table"), "postgres");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe("SELECT count(*) FROM tenant_table");
  });

  it("keeps %s as a non-executable leading comment", () => {
    for (const comment of ["/* ordinary */", "/*unknown*/", "/* proxy */", "/*PROXY*/"]) {
      const sql = `${comment}\nSHOW PROXY STATUS`;
      const candidates = buildExecutionCandidates(sql, indexOf(sql, "STATUS"), "mysql");

      expect(executionCandidateForMode(candidates, "current")?.sql).toBe("SHOW PROXY STATUS");
    }
  });

  it("does not preserve a proxy directive separated from SQL by another comment", () => {
    for (const sql of ["/*proxy*/\n/* audit */\nSHOW PROXY STATUS", "/*proxy*/\n-- audit\nSHOW PROXY STATUS"]) {
      const candidates = buildExecutionCandidates(sql, indexOf(sql, "STATUS"), "mysql");

      expect(executionCandidateForMode(candidates, "current")?.sql).toBe("SHOW PROXY STATUS");
    }
  });

  it("does not preserve the proxy directive for other database types", () => {
    const sql = "/*proxy*/\nSHOW PROXY STATUS";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "STATUS"), "postgres");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe("SHOW PROXY STATUS");
  });

  it("keeps existing hints without allowing them between the proxy directive and SQL", () => {
    expect(splitSqlStatementRanges("/*+ route */\n/*proxy*/SHOW PROXY STATUS", "mysql")[0]?.sql).toBe("/*proxy*/SHOW PROXY STATUS");
    expect(splitSqlStatementRanges("/*proxy*/\n/*+ route */\nSHOW PROXY STATUS", "mysql")[0]?.sql).toBe("/*+ route */\nSHOW PROXY STATUS");
  });

  it("uses the cursor statement for the first candidate when there is no selection", () => {
    const sql = "SELECT *\nFROM users\nWHERE active = 1";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "users"));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("all");
  });

  it("uses the whole set-operation statement for cursor execution candidates", () => {
    const sql = "select * from tbA\nunion\nselect * from tbB\nSELECT * FROM logs;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "tbA"));

    expect(candidateSummaries(candidates)).toEqual(["cursor:select * from tbA\nunion\nselect * from tbB", "all:select * from tbA\nunion\nselect * from tbB\nSELECT * FROM logs;"]);
  });

  it("uses the current command line for Redis cursor candidates", () => {
    const sql = "GET user:1\nDEL user:2\nHGETALL user:3";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "user:2"), "redis");
    expect(candidateSummaries(candidates)).toEqual(["cursor:DEL user:2", "all:GET user:1\nDEL user:2\nHGETALL user:3"]);
    expect(candidateLabels(candidates)).toEqual(["currentCommand", "allCommands"]);
  });

  it("returns only all for Redis when the cursor is on a comment line", () => {
    const sql = "GET user:1\n# comment\nDEL user:2";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "comment"), "redis");
    expect(candidateSummaries(candidates)).toEqual(["all:GET user:1\n# comment\nDEL user:2"]);
  });

  it("returns current + all when the cursor is in indentation before a statement", () => {
    const sql = "SELECT 1;\n    SELECT 2;";
    const indentationPos = sql.indexOf("    SELECT 2") + 2;
    const candidates = buildExecutionCandidates(sql, indentationPos);
    expect(candidateSummaries(candidates)).toEqual(["cursor:SELECT 2", "all:SELECT 1;\n    SELECT 2;"]);
    expect(candidateLabels(candidates)).toEqual(["currentStatement", "allStatements"]);
  });

  it("keeps a MySQL FORCE INDEX query current when its semicolon is on the next line", () => {
    const firstStatement = `SELECT count(*)
FROM cus_loan_status_copy1 t2
LEFT JOIN case_allocation_details_copy1 t4 FORCE INDEX(idx_debt_case_number)
  ON t2.caseno = t4.debt_case_number
WHERE t2.product_name = '12345'
;`;
    const sql = `${firstStatement}\n\nSELECT count(*) FROM cus_loan_status_copy1;`;
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "12345"), "mysql");

    expect(candidateKinds(candidates)).toEqual(["cursor", "all"]);
    expect(executionCandidateForMode(candidates, "current")?.sql.trim()).toBe(firstStatement.replace(/\n;$/, ""));
  });

  it("uses the current statement when the cursor is immediately after its semicolon before a blank line", () => {
    const sql = "select 1;\n\nselect 2;";
    const cursorAfterFirstSemicolon = sql.indexOf(";") + 1;
    const candidates = buildExecutionCandidates(sql, cursorAfterFirstSemicolon);
    expect(candidateSummaries(candidates)).toEqual(["cursor:select 1", "all:select 1;\n\nselect 2;"]);
  });

  it("uses the final soft statement when the cursor follows trailing EOF whitespace", () => {
    const sql = "SELECT 1\nSELECT 2 ";
    const candidates = buildExecutionCandidates(sql, sql.length);
    expect(candidateSummaries(candidates)).toEqual(["cursor:SELECT 2", "all:SELECT 1\nSELECT 2"]);
  });

  it("uses the multi-line cursor statement at a trailing-whitespace tail instead of falling back to the whole script", () => {
    const sql = "WITH x AS (SELECT 1)\nSELECT 2   \nSELECT 3;";
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;
    const candidates = buildExecutionCandidates(sql, contentEnd + 1, "mysql");

    expect(candidateKinds(candidates)).toEqual(["cursor", "all"]);
    expect(candidates[0].sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
    expect(executionCandidateForMode(candidates, "current")?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
  });

  it("uses the cursor statement at a semicolon-terminated multi-line tail instead of swallowing the following statement", () => {
    const sql = "SELECT 0;\nWITH x AS (SELECT 1)\nSELECT 2   \nSELECT 3;";
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;
    const candidates = buildExecutionCandidates(sql, contentEnd + 2, "mysql");

    expect(candidates[0].kind).toBe("cursor");
    expect(candidates[0].sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
  });

  it("submits only the middle statement for a trailing-whitespace cursor on its non-final line (no semicolons before)", () => {
    const expected = "SELECT * FROM `users` AS uu   \nWHERE id = 2";
    const pos = trailingSpacePositionsAfter(screenshotSqlNoSemi, "uu")[0];
    const candidates = buildExecutionCandidates(screenshotSqlNoSemi, pos, "mysql");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe(expected);
    expect(executionCandidateForMode(candidates, "all")?.sql).toBe(screenshotSqlNoSemi);
  });

  it("submits only the middle statement for a trailing-whitespace cursor on its non-final line (semicolons before)", () => {
    const expected = "SELECT * FROM `users` AS uu   \nWHERE id = 2";
    const pos = trailingSpacePositionsAfter(screenshotSqlWithSemi, "uu")[0];
    const candidates = buildExecutionCandidates(screenshotSqlWithSemi, pos, "mysql");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe(expected);
  });

  it("submits only the middle statement, not the merged script, for a trailing-whitespace cursor on its last line", () => {
    const sql = "SELECT 1;\nSELECT * FROM `users` AS uu\nWHERE id = 2   \nSELECT * FROM `orders`;";
    const expected = "SELECT * FROM `users` AS uu\nWHERE id = 2";
    const pos = trailingSpacePositionsAfter(sql, "= 2")[0];
    const candidates = buildExecutionCandidates(sql, pos, "mysql");

    expect(executionCandidateForMode(candidates, "current")?.sql).toBe(expected);
  });

  it("uses the final soft statement when the cursor is on a standalone trailing semicolon", () => {
    const sql = "SELECT * FROM `t_0001`\nSELECT * FROM `t_0001` LIMIT 1\n;";
    const candidates = buildExecutionCandidates(sql, sql.lastIndexOf(";"), "mysql");

    expect(candidateSummaries(candidates)).toEqual(["cursor:SELECT * FROM `t_0001` LIMIT 1", "all:SELECT * FROM `t_0001`\nSELECT * FROM `t_0001` LIMIT 1\n;"]);
  });

  it("dedupes when the cursor statement equals the full document", () => {
    const sql = "SELECT 1;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "1"));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("all");
  });

  it("returns only 'all' when the cursor is on a blank line", () => {
    const sql = "SELECT 1;\n\nSELECT 2;";
    const candidates = buildExecutionCandidates(sql, sql.indexOf("\n") + 1);
    expect(candidateKinds(candidates)).toEqual(["all"]);
    expect(candidates[0].supportedKinds).toEqual(["all"]);
    expect(executionCandidateForMode(candidates, "current")).toBeNull();
    expect(executionCandidateForMode(candidates, "current", { executeAllOnBlankLine: true })).toBe(candidates[0]);
    expect(executionCandidateForMode(candidates, "all")).toBe(candidates[0]);
  });

  it("marks a deduplicated single-statement candidate as both current and all", () => {
    const sql = "SELECT 1;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "1"));

    expect(candidates[0].supportedKinds).toEqual(["cursor", "all"]);
  });

  it("returns no candidates for an empty document", () => {
    expect(buildExecutionCandidates("", 0)).toEqual([]);
  });

  it("returns only 'all' when the cursor has no statement but the document has SQL", () => {
    // Cursor past the end on a trailing blank line.
    const sql = "SELECT 1;\nSELECT 2;\n";
    const candidates = buildExecutionCandidates(sql, sql.length);
    expect(candidateKinds(candidates)).toEqual(["all"]);
  });

  it("uses the MySQL statement body for delimiter scripts", () => {
    const sql = "select COUNT(1) FROM your_table;\ndelimiter ;;\nselect COUNT(1) FROM your_table;\n\n;;\ndelimiter ;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "COUNT", 2), "mysql");
    expect(candidateSummaries(candidates)).toEqual(["cursor:select COUNT(1) FROM your_table;", "all:select COUNT(1) FROM your_table;\ndelimiter ;;\nselect COUNT(1) FROM your_table;\n\n;;\ndelimiter ;"]);
  });

  it("builds a cursor candidate for a MySQL delimiter command line (issue #9485)", () => {
    const sql = "select COUNT(1) FROM your_table;\ndelimiter ;;\nselect COUNT(1) FROM your_table;\n\n;;\ndelimiter ;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "delimiter"), "mysql");
    expect(candidateKinds(candidates)).toEqual(["cursor", "all"]);
    expect(candidates[0].sql).toBe("select COUNT(1) FROM your_table;");
  });

  it("uses the current SQL Server batch for cursor candidates", () => {
    const sql = "SELECT 1\nGO\nSELECT 2;";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "2"), "sqlserver");
    expect(candidateSummaries(candidates)).toEqual(["cursor:SELECT 2", "all:SELECT 1\nGO\nSELECT 2;"]);
  });

  it("uses a trailing SQL Server KILL command as the current statement", () => {
    const sql = "EXEC sp_who_lock\nDBCC INPUTBUFFER(580)\nKILL 580";
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "KILL"), "sqlserver");

    expect(candidateSummaries(candidates)).toEqual(["cursor:KILL 580", `all:${sql}`]);
  });

  it("keeps SQL Server IF/ELSE control-flow batches as one execution range", () => {
    const sql = [
      "IF EXISTS (SELECT 1 FROM ::fn_listextendedproperty('MS_Description','USER','dbo','TABLE','Categories','COLUMN','CategoryID'))",
      "BEGIN",
      "    EXEC sp_updateextendedproperty @name=N'MS_Description', @value=N'test', @level0type=N'USER', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'Categories', @level2type=N'COLUMN', @level2name=N'CategoryID'",
      "END",
      "ELSE",
      "BEGIN",
      "    EXEC sp_addextendedproperty @name=N'MS_Description', @value=N'test', @level0type=N'USER', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'Categories', @level2type=N'COLUMN', @level2name=N'CategoryID'",
      "END",
    ].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "sp_addextendedproperty"), "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([sql]);
    expect(candidateSummaries(candidates)).toEqual([`all:${sql}`]);
  });

  it("keeps a SQL Server IF/ELSE batch whole when it follows another statement", () => {
    const batch = ["IF NOT EXISTS (SELECT 1 FROM dbo.QRTZ_JOB_DETAILS WHERE job_name = N'x')", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2;", "END"].join("\n");
    const sql = `SELECT 1;\n${batch}`;
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["SELECT 1", batch]);
  });

  it("keeps a SQL Server IF/ELSE batch whole when its branches hold semicolons", () => {
    const sql = ["IF NOT EXISTS (SELECT 1 FROM dbo.QRTZ_JOB_DETAILS WHERE job_name = N'x')", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2;", "END"].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");
    const candidates = buildExecutionCandidates(sql, indexOf(sql, "SELECT 2"), "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([sql]);
    expect(candidateSummaries(candidates)).toEqual([`all:${sql}`]);
  });

  it("keeps SQL Server IF branches without BEGIN/END blocks whole", () => {
    const sql = [
      "IF NOT EXISTS (SELECT 1 FROM ::fn_listextendedproperty(N'MS_Description', N'USER', N'dbo', N'TABLE', N'Categories', N'COLUMN', N'CategoryID'))",
      "    EXEC sp_addextendedproperty @name=N'MS_Description', @value=N'test'",
      "ELSE",
      "    EXEC sp_updateextendedproperty @name=N'MS_Description', @value=N'test'",
    ].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([sql]);
  });

  it("keeps a SQL Server IF/BEGIN/END batch without ELSE whole", () => {
    const sql = ["IF @x = 1", "BEGIN", "    SELECT 1;", "    SELECT 2;", "END"].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([sql]);
  });

  it("keeps SQL Server WHILE batches whole", () => {
    const sql = ["WHILE @i < 10", "BEGIN", "    SET @i = @i + 1;", "    IF @i = 5 CONTINUE;", "END"].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([sql]);
  });

  it("does not merge SQL Server BEGIN TRAN statements with the following batch", () => {
    const sql = ["BEGIN TRAN;", "UPDATE dbo.T SET x = 1;", "COMMIT;"].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["BEGIN TRAN", "UPDATE dbo.T SET x = 1", "COMMIT"]);
  });

  const sqlServerTryCatchBatch = [
    "SET XACT_ABORT ON;",
    "",
    "BEGIN TRY",
    "    BEGIN TRANSACTION;",
    "",
    "    UPDATE [dbo].[Documents]",
    "    SET [Deleted] = 0",
    "    WHERE [Deleted] = 1;",
    "",
    "    DECLARE @Updated int = @@ROWCOUNT;",
    "",
    "    IF EXISTS (SELECT 1 FROM [dbo].[Documents] WHERE [Deleted] = 1)",
    "        THROW 50001, N'Rows with Deleted = 1 still exist.', 1;",
    "",
    "    COMMIT TRANSACTION;",
    "",
    "    SELECT N'OK' AS Result, @Updated AS RowsUpdated;",
    "END TRY",
    "BEGIN CATCH",
    "    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;",
    "    THROW;",
    "END CATCH;",
  ].join("\n");
  // The batch range starts at the real `BEGIN TRY` token, so the blank line
  // and semicolon around the statement are not part of it.
  const sqlServerTryCatchRange = sqlServerTryCatchBatch.slice(sqlServerTryCatchBatch.indexOf("BEGIN TRY")).replace(/;$/, "");

  // #13051: a top-level BEGIN TRY ... END TRY BEGIN CATCH ... END CATCH script
  // must execute as one batch — splitting it at the top-level `;` sends
  // fragments like `BEGIN TRANSACTION` alone and SQL Server rejects them.
  it("keeps a SQL Server top-level TRY/CATCH script as one batch after the leading statement", () => {
    const ranges = executableStatementRanges(sqlServerTryCatchBatch, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["SET XACT_ABORT ON", sqlServerTryCatchRange]);
  });

  it("keeps the statement after END CATCH as its own SQL Server range", () => {
    const ranges = executableStatementRanges(`${sqlServerTryCatchBatch}\nSELECT 999;`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["SET XACT_ABORT ON", sqlServerTryCatchRange, "SELECT 999"]);
  });

  it("keeps two consecutive SQL Server TRY/CATCH scripts as two ranges", () => {
    const second = sqlServerTryCatchBatch.replace(/\[dbo\]\.\[Documents\]/g, "[dbo].[Docs]");
    const ranges = executableStatementRanges(`${sqlServerTryCatchBatch}\n${second};`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["SET XACT_ABORT ON", sqlServerTryCatchRange, "SET XACT_ABORT ON", second.slice(second.indexOf("BEGIN TRY")).replace(/;$/, "")]);
  });

  it("keeps a SQL Server top-level plain BEGIN/END block whole", () => {
    const sql = ["BEGIN", "    SELECT 1;", "    SELECT 2;", "END"].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([sql]);
  });

  // A bare `BEGIN` is the first keystroke of every SQL Server block: the merge
  // reads the word after `BEGIN` to tell a block from `BEGIN TRAN`, and a
  // missing token must not be treated as one (it crashed the splitter).
  it("splits a lone SQL Server BEGIN without merging", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("BEGIN", "sqlserver"))).toEqual(["BEGIN"]);
  });

  it("splits a SQL Server BEGIN terminated by a semicolon without merging", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("BEGIN;", "sqlserver"))).toEqual(["BEGIN"]);
  });

  it("splits a SQL Server BEGIN followed by a comment without merging", () => {
    expect(rangeSqlTexts(splitSqlStatementRanges("BEGIN -- draft block", "sqlserver"))).toEqual(["BEGIN"]);
  });

  // #17411: T-SQL accepts an empty statement right after a module body's BEGIN
  // (`AS begin ; exec(...) ; end;`). The first `;` is not the statement end.
  it("keeps a SQL Server module body whose BEGIN is followed by a semicolon", () => {
    const sql = `CREATE PROCEDURE v5.APrcGetGridDataNav_Demo("@nManID" int, "@sUserID" varchar)
AS 
begin	
	;exec('select 1')
;end;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "sqlserver"))).toEqual([sql]);
    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "kingbase", { compatibilityMode: "sqlserver" }))).toEqual([sql]);
  });

  it("keeps a SQL Server IF batch whose BEGIN is followed by a semicolon", () => {
    const sql = ["IF @x = 1 BEGIN;", "SELECT 1;", "END", "SELECT 999;"].join("\n");

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual(["IF @x = 1 BEGIN;\nSELECT 1;\nEND", "SELECT 999"]);
  });

  it("ends a SQL Server TRY batch without a CATCH at END TRY", () => {
    const sql = ["BEGIN TRY", "    SELECT 1;", "END TRY", "SELECT 999;"].join("\n");
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["BEGIN TRY\n    SELECT 1;\nEND TRY", "SELECT 999"]);
  });

  // The depth carried across fragments decides where a batch ends: fragments
  // after the closing `END` are independent statements, so every following
  // statement keeps its own execution icon.
  it("does not swallow the statement after a SQL Server IF/ELSE batch", () => {
    const batch = ["IF NOT EXISTS (SELECT 1 FROM dbo.T WHERE n = N'x')", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2;", "END"].join("\n");
    const ranges = executableStatementRanges(`${batch}\nSELECT 999;`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([batch, "SELECT 999"]);
  });

  it("keeps two consecutive SQL Server IF/ELSE batches as two ranges", () => {
    const first = ["IF NOT EXISTS (SELECT 1 FROM dbo.T WHERE n = N'x')", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2;", "END"].join("\n");
    const second = ["IF NOT EXISTS (SELECT 1 FROM dbo.T WHERE n = N'y')", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2;", "END"].join("\n");
    const ranges = executableStatementRanges(`${first}\n${second}`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([first, second]);
  });

  it("does not merge a SQL Server batch across a GO separator", () => {
    const batch = ["IF NOT EXISTS (SELECT 1 FROM dbo.T WHERE n = N'x')", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2;", "END"].join("\n");
    const insert = "INSERT INTO dbo.T (n) VALUES (N'z')";
    const ranges = executableStatementRanges(`${batch}\nGO\n${insert};`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([batch, insert]);
  });

  it("ends a single-line SQL Server IF/BEGIN/END batch before the next statement", () => {
    const ranges = executableStatementRanges("IF @x = 1 BEGIN SELECT 1; END\nSELECT 999;", "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["IF @x = 1 BEGIN SELECT 1; END", "SELECT 999"]);
  });

  // T-SQL semicolons are optional: when the ELSE branch tail carries none, the
  // branch's own `END` and the next statement share one `;`-fragment, and the
  // second closure must replace the `ELSE`-continuing first one.
  it("ends a SQL Server IF/ELSE batch at the ELSE branch END without a semicolon", () => {
    const batch = ["IF @x = 1", "BEGIN", "    SELECT 1;", "END", "ELSE", "BEGIN", "    SELECT 2", "END"].join("\n");
    const ranges = executableStatementRanges(`${batch}\nSELECT 999;`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([batch, "SELECT 999"]);
  });

  it("keeps the comment after a SQL Server batch out of the next statement", () => {
    const batch = ["IF @x = 1", "BEGIN", "    SELECT 1;", "END"].join("\n");
    const ranges = executableStatementRanges(`${batch}\n-- gap\nSELECT 999;`, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([batch, "SELECT 999"]);
  });
});

// #15717: `IF <condition> <statement>` takes the following statement as its body,
// so a guard written on its own line and the body below it are one execution
// range. Running the guard alone is rejected by the server, and the body must not
// swallow the next guard.
describe("SQL Server IF/WHILE guard statements (#15717)", () => {
  const guardScript = ["if not exists (select 1 from systypes where name ='aaa')", "CREATE TYPE [dbo].[aaa] FROM [varchar](24) NULL", "", "if not exists (select 1 from systypes where name ='bbb')", "CREATE TYPE [dbo].[bbb] FROM [bit] NOT NULL"].join("\n");
  const firstGuardedCreateType = "if not exists (select 1 from systypes where name ='aaa')\nCREATE TYPE [dbo].[aaa] FROM [varchar](24) NULL";
  const secondGuardedCreateType = "if not exists (select 1 from systypes where name ='bbb')\nCREATE TYPE [dbo].[bbb] FROM [bit] NOT NULL";

  it("keeps every guard together with its CREATE TYPE body", () => {
    const ranges = executableStatementRanges(guardScript, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([firstGuardedCreateType, secondGuardedCreateType]);
  });

  it("frames the guarded statement at the caret instead of the next guard", () => {
    const frameAt = (needle: string, occurrence = 1) => statementRangeAtCursor(guardScript, indexOf(guardScript, needle, occurrence), "sqlserver")?.sql.trim();

    expect(frameAt("if not exists", 1)).toBe(firstGuardedCreateType);
    expect(frameAt("CREATE TYPE", 1)).toBe(firstGuardedCreateType);
    expect(frameAt("if not exists", 2)).toBe(secondGuardedCreateType);
    expect(frameAt("CREATE TYPE", 2)).toBe(secondGuardedCreateType);
    // The blank line between the two guarded statements frames nothing.
    expect(statementRangeAtCursor(guardScript, indexOf(guardScript, "\n\n") + 1, "sqlserver")).toBeNull();
  });

  it("resolves the execution candidate at a guard line to the guarded statement", () => {
    const candidates = buildExecutionCandidates(guardScript, indexOf(guardScript, "if not exists", 2), "sqlserver");

    expect(candidates[0]?.sql.trim()).toBe(secondGuardedCreateType);
  });

  it("keeps a guard with an UPDATE body together and leaves the next statement alone", () => {
    const sql = "IF @x=1\n  UPDATE t SET a=1\nSELECT 3";
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["IF @x=1\n  UPDATE t SET a=1", "SELECT 3"]);
  });

  it.each([
    ["IF 1=0 UPDATE t\nSET a=1", "SELECT 2"],
    ["IF 1=1\nUPDATE t SET a=1", "SET @x=2"],
    ["IF 1=1\nUPDATE t\nSET a=1", "SET @x=2"],
    ["IF 1=1\nINSERT INTO t VALUES(1)", "SELECT 2"],
    ["WHILE @n>0 INSERT INTO t(x)\nSELECT @n", "SELECT 2"],
    ["IF 1=0 INSERT INTO t(x) SELECT 1", "SELECT 2"],
    ["IF 1=0\nIF 2=2 UPDATE t\nSET a=1", "SET @x=2"],
  ])("keeps the guarded DML body %s separate from %s", (guarded, following) => {
    const sql = guarded + "\n" + following;
    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([guarded, following]);
    expect(statementRangeAtCursor(sql, guarded.length - 1, "sqlserver")?.sql).toBe(guarded);
    expect(buildExecutionCandidates(sql, sql.length - 1, "sqlserver")[0]?.sql).toBe(following);
  });

  it("keeps a WHILE guard with its SET body together", () => {
    const sql = "WHILE @i<10\nSET @i=@i+1\nSELECT 1";
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["WHILE @i<10\nSET @i=@i+1", "SELECT 1"]);
  });

  it("completes nested guards with the innermost body", () => {
    const sql = "IF a=1\n IF b=2\n  SELECT 1\nSELECT 2";
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["IF a=1\n IF b=2\n  SELECT 1", "SELECT 2"]);
  });

  it("keeps a guard whose body is a BEGIN TRANSACTION with that body", () => {
    const sql = "IF @x = 1\nBEGIN TRAN\nSELECT 2";
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual(["IF @x = 1\nBEGIN TRAN", "SELECT 2"]);
  });

  it("does not attach the next statement to a guard that already carries a body", () => {
    const inline = "IF @x=1 SELECT 1\nSELECT 2";
    const inlinePrint = "IF EXISTS (SELECT 1 FROM t) PRINT 'x'\nSELECT 2";
    const nextLinePrint = "IF NOT EXISTS (SELECT 1 FROM t)\nPRINT 'missing'\nSELECT 2";

    expect(rangeSqlTexts(executableStatementRanges(inline, "sqlserver"))).toEqual(["IF @x=1 SELECT 1", "SELECT 2"]);
    expect(rangeSqlTexts(executableStatementRanges(inlinePrint, "sqlserver"))).toEqual(["IF EXISTS (SELECT 1 FROM t) PRINT 'x'", "SELECT 2"]);
    expect(rangeSqlTexts(executableStatementRanges(nextLinePrint, "sqlserver"))).toEqual(["IF NOT EXISTS (SELECT 1 FROM t)\nPRINT 'missing'", "SELECT 2"]);
  });

  it.each([
    ["IF @x = 1", "OPEN c"],
    ["IF @x = 1 OPEN c", ""],
    ["WHILE @@FETCH_STATUS = 0", "FETCH NEXT FROM c INTO @value"],
    ["IF UPDATE([status])", "SELECT 1"],
    ["IF\n  UPDATE([status])", "SELECT 1"],
    ["IF UPDATE([status]) AND NOT EXISTS (SELECT 1 FROM t)", "OPEN c"],
    ["IF @x = 1 /* OPEN c */ AND dbo.f(@x) NOT IN (2, 3)", "SELECT 1"],
    ["IF @x IS NOT DISTINCT FROM .5 OR @x = 1e-3 OR @b = 0xFE", "SELECT 1"],
    ["IF @dt AT TIME ZONE 'UTC' IS NOT NULL", "SELECT 1"],
    ["IF @x BETWEEN 1 AND 3", "IF UPDATE([status])\nOPEN c"],
    ["IF CASE WHEN @x = 0 THEN N'OPEN' ELSE N'UPDATE' END = N'OPEN'", "SELECT 1"],
  ])("binds exactly one body for %s / %s", (guard, body) => {
    const guarded = [guard, body].filter(Boolean).join("\n");
    const sql = `${guarded}\nSELECT 2`;

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([guarded, "SELECT 2"]);
    expect(buildExecutionCandidates(sql, guarded.length - 1, "sqlserver")[0]?.sql).toBe(guarded);
    expect(statementRangeAtCursor(sql, indexOf(sql, "SELECT 2"), "sqlserver")?.sql).toBe("SELECT 2");
  });

  it.each(["IF @x = 1 SELECT 1", "IF UPDATE(c) SELECT 1", "IF\n  UPDATE(c)\nSELECT 1", "WHILE @x > 0\nSELECT 1"])("keeps a guarded editor range but marks a conditional batch result ambiguous (%s)", (sql) => {
    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([sql]);
    expect(sqlServerResultBatchRanges(sql)).toEqual({ hasImplicitBoundary: true });
    expect(sqlServerResultBatchRanges("USE next;\n" + sql)).toEqual({ hasImplicitBoundary: true, leadingUse: "USE next" });
    expect(sqlServerResultBatchRanges(sql + "\nSELECT 2")).toEqual({ hasImplicitBoundary: true });
  });

  it("keeps the same guard statements when they are terminated by semicolons", () => {
    const sql = `${firstGuardedCreateType};\n\n${secondGuardedCreateType};`;
    const ranges = executableStatementRanges(sql, "sqlserver");

    expect(rangeSqlTexts(ranges)).toEqual([firstGuardedCreateType, secondGuardedCreateType]);
  });

  it("keeps a guard with an inline body or a lone guard as one range", () => {
    const sql = "IF @x = 1 SELECT 1";

    expect(rangeSqlTexts(executableStatementRanges(sql, "sqlserver"))).toEqual([sql]);
    expect(rangeSqlTexts(executableStatementRanges("IF @x = 1", "sqlserver"))).toEqual(["IF @x = 1"]);
  });

  it("leaves other dialects' IF/WHILE lines out of the guard merge", () => {
    // MySQL has no line-oriented `IF` statement, so the line keeps its own range
    // exactly as it did before #15717.
    const sql = "IF @x=1\nSELECT 1\nSELECT 2";

    expect(rangeSqlTexts(executableStatementRanges(sql, "mysql"))).toEqual(["IF @x=1", "SELECT 1", "SELECT 2"]);
  });
});

describe("SQL Server implicit SELECT batch ranges", () => {
  it("only regards standalone SELECT queries as sortable, not a guarded result or mixed batch", () => {
    expect(isSqlServerSortableQuery("SELECT * FROM t ORDER BY id")).toBe(true);
    expect(isSqlServerSortableQuery("WITH c AS (SELECT * FROM t) SELECT * FROM c")).toBe(true);
    expect(isSqlServerSortableQuery("IF UPDATE(c) SELECT 1")).toBe(false);
    expect(isSqlServerSortableQuery("WHILE @x > 0 SELECT 1")).toBe(false);
    expect(isSqlServerSortableQuery("SELECT 1 IF @x=1 SELECT 2")).toBe(false);
    expect(isSqlServerSortableQuery("SELECT 1\nSELECT 2")).toBe(false);
  });

  it("splits same-line SELECTs while keeping a set operation, nested query and quoted text intact", () => {
    const first = "SELECT (SELECT 1) AS n UNION /* outer /* inner */ SELECT ignored */ ALL SELECT 2";
    const second = "SELECT [x]] SELECT y;] AS n, 'SELECT fake' AS note, @select FROM #select";
    const third = "SELECT #{SELECT}, ${SELECT}";
    const sql = `${first} ${second} ${third};`;
    const ranges = sqlServerResultBatchRanges(sql);

    expect(ranges?.hasImplicitBoundary).toBe(true);
    expect(ranges?.statements?.map((range) => range.sql)).toEqual([first, second, third]);
    expect(ranges?.statements?.slice(1).map((range) => range.hitFrom)).toEqual([first.length + 1, first.length + second.length + 2]);
  });

  it("ignores a SELECT inside a nested comment in a single query", () => {
    const sql = "SELECT * FROM t\n/* outer\n  /* nested */\n  SELECT ignored FROM other;\n*/\nORDER BY id;";

    expect(sqlServerResultBatchRanges(sql)).toBeUndefined();
    expect(executableStatementRanges(sql, "sqlserver").map((range) => range.sql)).toEqual([sql.slice(0, -1)]);
  });

  it("keeps nested comments out of the statement ranges on either side", () => {
    const sql = "SELECT 1 /* outer /* inner */ SELECT ignored */ SELECT 2;";
    expect(sqlServerResultBatchRanges(sql)?.statements?.map((range) => range.sql)).toEqual(["SELECT 1", "SELECT 2"]);
  });

  it.each([
    "INSERT INTO t (a) VALUES (1) SELECT a FROM t",
    "INSERT INTO t DEFAULT VALUES\nSELECT * FROM t",
    "SELECT id FROM a EXEC p SELECT id FROM b;",
    "SELECT id FROM a\nDECLARE @x INT = 1\nSELECT id FROM b;",
    "SELECT id FROM a DELETE FROM #t SELECT id FROM b;",
    "SELECT id FROM a ORDER BY id\nPRINT 'done';",
    "SELECT id FROM a ORDER BY id\nSET NOCOUNT ON;",
    "SELECT id FROM a ORDER BY id\nUSE other;",
  ])("detects implicit batches without guessing their output sources (%s)", (sql) => {
    expect(sqlServerResultBatchRanges(sql)).toEqual({ hasImplicitBoundary: true });
  });

  it("keeps an INSERT source query attached even with VALUES in a comment", () => {
    expect(sqlServerResultBatchRanges("INSERT INTO t (a) /* VALUES */\nSELECT a FROM src")).toBeUndefined();
  });

  it.each(["INSERT INTO t (a) EXEC dbo.p", "UPDATE STATISTICS dbo.t\nWITH FULLSCAN", "BACKUP DATABASE x TO DISK = N'f.bak'\nWITH COMPRESSION"])("keeps a statement without a SELECT on the regular path (%s)", (sql) => {
    expect(sqlServerResultBatchRanges(sql)).toBeUndefined();
  });

  it.each(["SELECT id FROM a ORDER BY id\nDESC", "SELECT id,\nshow,\nSET#1,\nUSE#1,\nPRINT#1\nFROM a", "SELECT TOP 2\nWITH TIES id FROM a\nWITH /* a hint */ (NOLOCK) ORDER BY id"])("does not treat a multiline T-SQL continuation as a new statement (%s)", (first) => {
    expect(sqlServerResultBatchRanges(first)).toBeUndefined();
    const second = "SELECT id FROM b";
    const batch = sqlServerResultBatchRanges(first + "\n" + second);
    expect(batch?.hasImplicitBoundary).toBe(true);
    expect(batch?.statements?.map(({ sql }) => sql)).toEqual([first, second]);
  });

  it("identifies setup and message statements without joining the adjacent SELECTs", () => {
    const sql = "USE other;\nSET NOCOUNT ON;\nSELECT * FROM a\nPRINT 'note' SELECT * FROM b PRINT 'end';";
    expect(sqlServerResultBatchRanges(sql)?.statements?.map(({ keyword, sql }) => [keyword, sql])).toEqual([
      ["USE", "USE other"],
      ["SET", "SET NOCOUNT ON"],
      ["SELECT", "SELECT * FROM a"],
      ["PRINT", "PRINT 'note'"],
      ["SELECT", "SELECT * FROM b"],
      ["PRINT", "PRINT 'end'"],
    ]);
  });

  it("does not treat variable or temporary-table names as set operators", () => {
    const sql = "SELECT @union SELECT * FROM #except SELECT 3;";
    expect(sqlServerResultBatchRanges(sql)?.statements?.map((range) => range.sql)).toEqual(["SELECT @union", "SELECT * FROM #except", "SELECT 3"]);
  });

  it.each(["AS throw", "throw"])("allows a THROW alias before another SELECT (%s)", (alias) => {
    const first = `SELECT id FROM a ${alias}`;
    const sql = `${first} SELECT id FROM b;`;
    expect(sqlServerResultBatchRanges(sql)?.statements?.map((range) => range.sql)).toEqual([first, "SELECT id FROM b"]);
    expect(sqlServerResultBatchRanges(`${first}; THROW 51000, 'failed', 1; SELECT id FROM b;`)).toBeUndefined();
  });

  it("ends the set operation at its parenthesized operand", () => {
    const first = "SELECT id FROM a UNION ALL (SELECT id FROM b)";
    const second = "SELECT id FROM c UNION /* outer /* inner */ a */ ALL SELECT id FROM d";
    const sql = `${first} ${second};`;
    expect(sqlServerResultBatchRanges(sql)?.statements?.map((range) => range.sql)).toEqual([first, second]);
  });

  it("keeps chained set operations together across consecutive line boundaries", () => {
    const first = ["SELECT id FROM a", "UNION ALL -- keep reading the first query", "SELECT id FROM b", "INTERSECT", "SELECT id FROM c", "EXCEPT", "SELECT id FROM d"].join("\n");
    const second = "SELECT id FROM e\nUNION\nSELECT id FROM f";
    const third = "SELECT id FROM g";
    const sql = `${first}\n${second}\n${third};`;

    expect(sqlServerResultBatchRanges(sql)?.statements?.map((range) => range.sql)).toEqual([first, second, third]);
    expect(executableStatementRanges(sql, "sqlserver").map((range) => range.sql)).toEqual([first, second, third]);
  });
});

describe("nested execution candidates (#15213)", () => {
  it("offers the peeled subquery and keeps current mode on the full statement", () => {
    const sql = "INSERT INTO t (a) SELECT a FROM (SELECT 1 AS a) src;";
    const cursor = indexOf(sql, "1 AS a");
    const candidates = buildExecutionCandidates(sql, cursor);

    expect(candidateKinds(candidates)).toEqual(["nested", "all"]);
    expect(candidates[0].sql).toBe("SELECT 1 AS a");
    // The bracket peel must drop the `src` alias — running `SELECT 1 AS a) src`
    // would be a syntax error, and keeping the alias would run the outer shape.
    expect(candidates[0].sql.endsWith(") src")).toBe(false);
    // cursor 候选的真实契约包含结尾分号（statementRangeAtCursor 语义）
    expect(executionCandidateForMode(candidates, "current")?.sql).toBe(sql);
  });

  it("sorts nested candidates innermost-first across nesting levels", () => {
    const sql = "SELECT * FROM (SELECT * FROM (SELECT 1) x) y;";
    const cursor = indexOf(sql, "SELECT 1");
    const candidates = buildExecutionCandidates(sql, cursor);

    expect(candidateKinds(candidates)).toEqual(["nested", "nested", "all"]);
    expect(candidates[0].sql).toBe("SELECT 1");
    expect(candidates[0].level).toBe(1);
    // The middle peel keeps `x`: it is the inner subquery's alias inside the
    // middle FROM clause, so the executable form of the middle query needs it.
    expect(candidates[1].sql).toBe("SELECT * FROM (SELECT 1) x");
    expect(candidates[1].level).toBe(2);
  });

  it("offers nothing when the cursor is outside every bracket group", () => {
    const sql = "SELECT * FROM (SELECT 1) x WHERE id = 1;";
    const cursor = indexOf(sql, "id = 1");
    const candidates = buildExecutionCandidates(sql, cursor);

    expect(candidateKinds(candidates)).toEqual(["all"]);
  });

  it("does not treat function-argument or value-list brackets as executable queries", () => {
    const callSql = "SELECT f(a, (1 + 2)) FROM t;";
    expect(buildExecutionCandidates(callSql, indexOf(callSql, "1 + 2")).every((item) => item.kind !== "nested")).toBe(true);

    const valuesSql = "INSERT INTO t VALUES (1, 2);";
    expect(buildExecutionCandidates(valuesSql, indexOf(valuesSql, "1, 2")).every((item) => item.kind !== "nested")).toBe(true);
  });

  it("ignores brackets inside string literals", () => {
    const sql = "SELECT '(' FROM t WHERE c = ')';";
    const cursor = indexOf(sql, "FROM t");
    expect(buildExecutionCandidates(sql, cursor).every((item) => item.kind !== "nested")).toBe(true);
  });

  it("offers nothing for an unterminated bracket group", () => {
    const sql = "SELECT * FROM (SELECT 1";
    expect(buildExecutionCandidates(sql, indexOf(sql, "SELECT 1")).every((item) => item.kind !== "nested")).toBe(true);
  });

  it("skips nested collection inside Oracle PL/SQL anonymous blocks", () => {
    const sql = "BEGIN UPDATE t SET a = 1 WHERE b IN (SELECT c FROM d); END;";
    const cursor = indexOf(sql, "SELECT c");
    expect(buildExecutionCandidates(sql, cursor, "oracle").every((item) => item.kind !== "nested")).toBe(true);
  });

  it("adds a nested candidate next to cursor + all for later statements", () => {
    const inner = "SELECT 2";
    const sql = `SELECT 1;\nINSERT INTO t SELECT * FROM (${inner}) s;`;
    const cursor = indexOf(sql, inner);
    const candidates = buildExecutionCandidates(sql, cursor);

    expect(candidateKinds(candidates)).toEqual(["nested", "cursor", "all"]);
    expect(candidates[0].sql).toBe(inner);
    // 非文末语句的分号是分隔符，不进 cursor 候选（文末语句则含尾分号）
    expect(executionCandidateForMode(candidates, "current")?.sql).toBe(`INSERT INTO t SELECT * FROM (${inner}) s`);
  });
});

describe("hasMultipleExecutionTargets", () => {
  it("returns false for a single SQL statement", () => {
    expect(hasMultipleExecutionTargets("SELECT 1;")).toBe(false);
  });

  it("returns true for multiple SQL statements", () => {
    expect(hasMultipleExecutionTargets("SELECT 1;\nSELECT 2;")).toBe(true);
  });

  it("ignores comments when counting SQL statements", () => {
    expect(hasMultipleExecutionTargets("-- check one thing\nSELECT 1;")).toBe(false);
  });

  it("counts executable Redis command lines", () => {
    expect(hasMultipleExecutionTargets("GET user:1", "redis")).toBe(false);
    expect(hasMultipleExecutionTargets("GET user:1\n# comment\nDEL user:2", "redis")).toBe(true);
  });

  it("counts MySQL delimiter scripts by executable statements", () => {
    const sql = "select COUNT(1) FROM your_table;\ndelimiter ;;\nselect COUNT(1) FROM your_table;\n\n;;\ndelimiter ;";
    expect(hasMultipleExecutionTargets(sql, "mysql")).toBe(true);
  });

  it("counts MySQL routine blocks without delimiter by executable statements", () => {
    expect(hasMultipleExecutionTargets(mysqlRoutineFixture, "mysql")).toBe(true);
  });

  it("counts SQL Server GO batches as multiple execution targets", () => {
    expect(hasMultipleExecutionTargets("SELECT 1\nGO\nSELECT 2", "sqlserver")).toBe(true);
  });

  it("does not show multiple targets for MySQL DESC UPDATE joins", () => {
    const sql = "desc update  test_orders a\njoin test_users b\non a.id=b.id \nset a.name = '张三'\nwhere b.id > 10;";
    expect(hasMultipleExecutionTargets(sql, "mysql")).toBe(false);
  });

  it("uses the selected PostgreSQL comment policy for generic JDBC ranges", () => {
    const sql = "/* outer /* inner */ SELECT 1; */ SELECT 2;";
    const parameterOptions = { syntaxDialect: "postgres" as const };

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "jdbc", parameterOptions))).toEqual(["SELECT 2"]);
    expect(rangeSqlTexts(executableStatementRanges(sql, "jdbc", parameterOptions))).toEqual(["SELECT 2"]);
    expect(statementRangeAtCursor(sql, sql.indexOf("SELECT 2"), "jdbc", parameterOptions)?.sql.trim()).toBe("SELECT 2");
  });

  it("uses the selected ClickHouse line-comment policy for generic JDBC ranges", () => {
    const sql = "// slash; comment\nSELECT 1;\n# hash; comment\nSELECT 2;\n#! bang; comment\nSELECT 3;";
    const parameterOptions = { syntaxDialect: "clickhouse" as const };

    expect(rangeSqlTexts(splitSqlStatementRanges(sql, "jdbc", parameterOptions))).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    expect(rangeSqlTexts(executableStatementRanges(sql, "jdbc", parameterOptions))).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
    expect(statementRangeAtCursor(sql, sql.indexOf("SELECT 2"), "jdbc", parameterOptions)?.sql.trim()).toBe("SELECT 2");
  });

  it("uses ClickHouse string escaping and ALTER UPDATE boundaries for generic JDBC ranges", () => {
    const parameterOptions = { syntaxDialect: "clickhouse" as const };
    const stringSql = String.raw`SELECT 'a\'; SELECT 2;'`;
    const mutation = "ALTER TABLE events\nUPDATE value = 1\nWHERE id = 42";
    const mutationSql = `${mutation};\nSELECT * FROM events;`;

    expect(rangeSqlTexts(splitSqlStatementRanges(stringSql, "jdbc", parameterOptions))).toEqual([stringSql]);
    expect(rangeSqlTexts(executableStatementRanges(mutationSql, "jdbc", parameterOptions))).toEqual([mutation, "SELECT * FROM events"]);
  });

  it("keeps nested comments in PostgreSQL EXPLAIN prefixes with the target", () => {
    const sql = "EXPLAIN /* outer /* inner */ note */\nSELECT 1;";
    const expected = sql.slice(0, -1);

    expect(statementRangeAtCursor(sql, sql.indexOf("SELECT 1"), "postgres")?.sql.trim()).toBe(expected);
  });

  it("resolves generic JDBC ClickHouse hash comments directly in startsHashLineComment", () => {
    const parameterOptions = { syntaxDialect: "clickhouse" as const };
    expect(startsHashLineComment("# note", 0, "jdbc", parameterOptions)).toBe(true);
    expect(startsHashLineComment("#! bang", 0, "jdbc", parameterOptions)).toBe(true);
    expect(startsHashLineComment("#bare", 0, "jdbc", parameterOptions)).toBe(false);
    expect(startsHashLineComment("# note", 0, "jdbc", { syntaxDialect: "postgres" })).toBe(false);
  });

  it("ignores SQL*Plus PROMPT directive lines in Oracle-mode dialects without breaking following PL/SQL blocks", () => {
    const plsql = `declare
  v_rowcount number(5);
begin
  select count(1) into v_rowcount from rdata_query_function;
end;`;
    const script = `prompt 表rdata_query_function数据变更...
${plsql}
/
  PROMPT Don't fail; /* unclosed comment in display text
SELECT 1 FROM dual;
PROMPT`;

    for (const [databaseType, options] of [
      ["oracle", undefined],
      ["oceanbase-oracle", undefined],
      ["gaussdb", undefined],
      ["dameng", undefined],
      ["opengauss", { compatibilityMode: "A" }],
      ["kingbase", { compatibilityMode: "oracle" }],
      ["jdbc", { syntaxDialect: "oracle" as const }],
    ] as const) {
      const ranges = splitSqlStatementRanges(script, databaseType, options);
      expect(rangeSqlTexts(ranges), `${databaseType}`).toEqual([plsql, "SELECT 1 FROM dual"]);
      const cursor = indexOf(script, "v_rowcount from");
      expect(statementRangeAtCursor(script, cursor, databaseType, options)?.sql.trim()).toBe(plsql);
    }
  });

  it("preserves prompt identifiers inside SQL/PLSQL statements and in non-Oracle dialects", () => {
    const columnQuery = `SELECT
  id,
  prompt
FROM templates;`;
    const createTable = `CREATE TABLE templates (
  id NUMBER,
  prompt VARCHAR2(200)
);`;
    const plsqlVar = `DECLARE
  prompt VARCHAR2(100);
BEGIN
  prompt := 'line1
prompt inside literal';
END;`;

    for (const sql of [columnQuery, createTable]) {
      expect(rangeSqlTexts(splitSqlStatementRanges(sql, "oracle"))).toEqual([sql.slice(0, -1)]);
    }
    expect(rangeSqlTexts(splitSqlStatementRanges(plsqlVar, "oracle"))).toEqual([plsqlVar]);

    const sameLineAfterSemi = "SELECT 1 FROM dual; PROMPT not a directive";
    expect(rangeSqlTexts(splitSqlStatementRanges(sameLineAfterSemi, "oracle"))).toEqual(["SELECT 1 FROM dual", "PROMPT not a directive"]);

    const nonOracleScript = "PROMPT hello\nSELECT 1;";
    for (const [databaseType, options] of [
      ["mysql", undefined],
      ["postgres", undefined],
      ["sqlserver", undefined],
      ["sqlite", undefined],
      ["opengauss", { compatibilityMode: "B" }],
      ["kingbase", { compatibilityMode: "pg" }],
    ] as const) {
      expect(rangeSqlTexts(splitSqlStatementRanges(nonOracleScript, databaseType, options))[0]).toContain("PROMPT hello");
    }
  });

  it("ignores apostrophes, END;, and standalone slash lines inside Oracle q-quoted literals", () => {
    const script = [
      "CREATE OR REPLACE PROCEDURE p_quote AS",
      "  v_a VARCHAR2(200) := q'[it's not END;",
      "/",
      "still literal]';",
      "  v_b NVARCHAR2(200) := nq'{another's END; /}';",
      "BEGIN",
      "  NULL;",
      "END;",
      "/",
      "-- second proc",
      "CREATE OR REPLACE PROCEDURE p_next AS",
      "BEGIN",
      "  NULL;",
      "END;",
      "/",
    ].join("\n");

    for (const db of ["oracle", "oceanbase-oracle", "dameng"] as const) {
      const ranges = splitSqlStatementRanges(script, db);
      expect(ranges).toHaveLength(2);
      expect(ranges[0]?.sql).toContain("still literal]");
      expect(ranges[1]?.sql).toContain("CREATE OR REPLACE PROCEDURE p_next AS");
    }
  });
});

describe("supportsExecutionTargetPicker", () => {
  it("enables the picker for SQL database connections, Redis, and Elasticsearch", () => {
    expect(supportsExecutionTargetPicker("mysql")).toBe(true);
    expect(supportsExecutionTargetPicker("postgres")).toBe(true);
    expect(supportsExecutionTargetPicker("sqlserver")).toBe(true);
    expect(supportsExecutionTargetPicker("sqlite")).toBe(true);
    expect(supportsExecutionTargetPicker("jdbc")).toBe(true);
    expect(supportsExecutionTargetPicker("redis")).toBe(true);
    expect(supportsExecutionTargetPicker("mongodb")).toBe(false);
    expect(supportsExecutionTargetPicker("elasticsearch")).toBe(true);
    expect(supportsExecutionTargetPicker("easysearch")).toBe(true);
    expect(supportsExecutionTargetPicker("meilisearch")).toBe(true);
    expect(supportsExecutionTargetPicker("qdrant")).toBe(false);
    expect(supportsExecutionTargetPicker("milvus")).toBe(false);
    expect(supportsExecutionTargetPicker("weaviate")).toBe(false);
    expect(supportsExecutionTargetPicker("chromadb")).toBe(false);
    expect(supportsExecutionTargetPicker("etcd")).toBe(false);
    expect(supportsExecutionTargetPicker("zookeeper")).toBe(false);
    expect(supportsExecutionTargetPicker("mq")).toBe(false);
    expect(supportsExecutionTargetPicker("neo4j")).toBe(false);
    expect(supportsExecutionTargetPicker("victoriametrics")).toBe(false);
    expect(supportsExecutionTargetPicker(undefined)).toBe(false);
  });
});
