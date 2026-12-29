import { describe, expect, it } from "vitest";
import { containsDdlStatement, detectBlockedDdl, evaluateSqlDangerGuard, isInteractiveDdlBlockingEnabled } from "../ddlExecutionGuard";

describe("detectBlockedDdl", () => {
  it.each([
    ["CREATE TABLE users (id INT PRIMARY KEY)", "mysql", ["CREATE"]],
    ["CREATE OR REPLACE VIEW active_users AS SELECT * FROM users", "postgres", ["CREATE"]],
    ["CREATE INDEX idx_users_email ON users (email)", "postgres", ["CREATE"]],
    ["ALTER TABLE users ADD COLUMN age INT", "mysql", ["ALTER"]],
    ["DROP TABLE IF EXISTS users", "mysql", ["DROP"]],
    ["DROP DATABASE staging", "mysql", ["DROP"]],
    ["TRUNCATE TABLE audit_logs", "postgres", ["TRUNCATE"]],
    ["TRUNCATE audit_logs", "mysql", ["TRUNCATE"]],
    ["RENAME TABLE users TO users_archive", "mysql", ["RENAME"]],
    ["GRANT SELECT ON users TO analyst", "postgres", ["GRANT"]],
    ["REVOKE SELECT ON users FROM analyst", "postgres", ["REVOKE"]],
    ["DENY SELECT ON dbo.users TO guest", "sqlserver", ["DENY"]],
    ["COMMENT ON TABLE users IS 'core accounts'", "postgres", ["COMMENT"]],
    ["REINDEX TABLE users", "postgres", ["REINDEX"]],
    ["((DROP TABLE users))", "mysql", ["DROP"]],
  ])("detects single DDL statement: %s", (sql, dialect, expectedOps) => {
    const assessment = detectBlockedDdl(sql, dialect);
    expect(assessment).toEqual({
      blocked: true,
      operations: expectedOps,
      firstOperation: expectedOps[0],
    });
    expect(containsDdlStatement(sql, dialect)).toBe(true);
  });

  it("detects DDL preceded by single-line and block comments", () => {
    const sql = `
      -- Ticket #16196 migration
      /* multi-line
         leading comment */
      ALTER TABLE orders ADD COLUMN status VARCHAR(32);
    `;
    expect(detectBlockedDdl(sql, "mysql")).toEqual({
      blocked: true,
      operations: ["ALTER"],
      firstOperation: "ALTER",
    });
  });

  it("detects DDL hidden inside multi-statement batches and preserves distinct verbs", () => {
    const sql = "SELECT 1; INSERT INTO audit VALUES (1); ALTER TABLE users ADD COLUMN c INT; DROP VIEW v_users; ALTER TABLE orders DROP COLUMN x;";
    expect(detectBlockedDdl(sql, "mysql")).toEqual({
      blocked: true,
      operations: ["ALTER", "DROP"],
      firstOperation: "ALTER",
    });
  });

  it("detects DDL inside transactions, SQL Server GO batches, and MySQL DELIMITER scripts", () => {
    expect(detectBlockedDdl("BEGIN; CREATE TABLE tmp_t (id INT); COMMIT;", "postgres")).toMatchObject({
      blocked: true,
      operations: ["CREATE"],
    });
    expect(detectBlockedDdl("SELECT 1\nGO\nTRUNCATE TABLE dbo.logs", "sqlserver")).toMatchObject({
      blocked: true,
      operations: ["TRUNCATE"],
    });
    expect(detectBlockedDdl("DELIMITER $$\nCREATE PROCEDURE demo()\nBEGIN\n  SELECT 1;\nEND$$\nDELIMITER ;", "mysql")).toMatchObject({
      blocked: true,
      firstOperation: "CREATE",
    });
  });

  it("detects DDL inside dialect edge cases such as MySQL executable comments, SQL Server #temp, and Postgres backslash strings", () => {
    expect(detectBlockedDdl("SELECT 1; /*!50000 DROP TABLE users */;", "mysql")).toMatchObject({
      blocked: true,
      operations: ["DROP"],
    });
    expect(detectBlockedDdl("SELECT * FROM #tmp; DROP TABLE users;", "sqlserver")).toMatchObject({
      blocked: true,
      operations: ["DROP"],
    });
    expect(detectBlockedDdl("SELECT 'dir\\'; ALTER TABLE users ADD COLUMN c INT;", "postgres")).toMatchObject({
      blocked: true,
      operations: ["ALTER"],
    });
    expect(detectBlockedDdl("EXPLAIN ANALYZE DROP TABLE users", "postgres")).toMatchObject({
      blocked: true,
      operations: ["DROP"],
    });
    expect(detectBlockedDdl("SET @x = (DROP TABLE users)", "mysql")).toMatchObject({
      blocked: true,
      operations: ["DROP"],
    });
  });

  it.each([
    ["SELECT * FROM users WHERE id = 1", "mysql"],
    ["SHOW CREATE TABLE users", "mysql"],
    ["SHOW TABLES", "mysql"],
    ["DESCRIBE users", "mysql"],
    ["DESC users", "mysql"],
    ["EXPLAIN SELECT * FROM users", "postgres"],
    ["EXPLAIN (FORMAT JSON) SELECT * FROM users", "postgres"],
    ["EXPLAIN ANALYZE SELECT * FROM users", "postgres"],
    ["EXPLAIN DROP TABLE users", "postgres"],
    ["SELECT 'CREATE TABLE t(id int)', 'ALTER TABLE t', 'DROP TABLE t', 'TRUNCATE TABLE t', 'RENAME TABLE a TO b' FROM dual", "mysql"],
    ['SELECT "DROP TABLE users", `ALTER TABLE` FROM notes', "mysql"],
    ["-- CREATE TABLE fake (id INT);\n/* DROP TABLE users; TRUNCATE TABLE logs; */\nSELECT 1;", "mysql"],
    ["SELECT * FROM users -- RENAME TABLE a TO b\nWHERE status = 'DROP'", "postgres"],
    ["SELECT $$CREATE TABLE fake (id INT); DROP TABLE fake;$$", "postgres"],
    ["SELECT E'it\\'s; DROP TABLE users;'", "postgres"],
    ["SELECT q'[ALTER TABLE users DROP COLUMN a;]' FROM dual", "oracle"],
    ["WITH recent AS (SELECT id, comment, rename_flag FROM notes) SELECT * FROM recent", "postgres"],
    ["WITH a AS (SELECT 1), b AS (SELECT comment FROM notes) INSERT INTO log_tbl SELECT * FROM b", "postgres"],
    ["INSERT INTO audit_log (sql_text) VALUES ('DROP TABLE users')", "mysql"],
    ["UPDATE notes SET comment = 'TRUNCATE TABLE t' WHERE id = 1", "mysql"],
    ["DELETE FROM notes WHERE id = 1", "mysql"],
    ["BEGIN; UPDATE accounts SET balance = balance - 10 WHERE id = 1; COMMIT;", "postgres"],
    ["SET NAMES utf8mb4; SET @msg = 'DROP TABLE users'; SET comment = 'ok';", "mysql"],
    ["", "mysql"],
    ["   -- only comment", "mysql"],
  ])("does not misclassify read, DML, transaction, comment, or string literal SQL: %s", (sql, dialect) => {
    expect(detectBlockedDdl(sql, dialect)).toEqual({
      blocked: false,
      operations: [],
    });
    expect(containsDdlStatement(sql, dialect)).toBe(false);
  });

  it("ignores non-SQL protocols and REST requests while still guarding Elasticsearch SQL", () => {
    expect(detectBlockedDdl("FLUSHALL", "redis").blocked).toBe(false);
    expect(detectBlockedDdl("db.users.find({})", "mongodb").blocked).toBe(false);
    expect(detectBlockedDdl('POST /movies/_search\n{"query":{"match_all":{}}}', "elasticsearch").blocked).toBe(false);
    expect(detectBlockedDdl("DELETE /movies", "elasticsearch").blocked).toBe(false);
    expect(detectBlockedDdl("SELECT * FROM movies", "elasticsearch").blocked).toBe(false);
    expect(detectBlockedDdl("DROP TABLE movies", "elasticsearch")).toMatchObject({ blocked: true, operations: ["DROP"] });
  });
});

describe("evaluateSqlDangerGuard", () => {
  const isDanger = (sql: string) => /^\s*(DROP|DELETE|TRUNCATE|ALTER|UPDATE|MERGE|REPLACE)\b/i.test(sql);

  it("prioritizes interactive DDL blocking over dangerous SQL confirmation when both are enabled", () => {
    expect(
      evaluateSqlDangerGuard("DROP TABLE users", {
        databaseType: "mysql",
        confirmDangerousSqlExecution: true,
        blockDdlExecution: true,
        isDangerousSql: isDanger,
      }),
    ).toEqual({
      action: "block-ddl",
      operations: ["DROP"],
      firstOperation: "DROP",
    });
  });

  it("still requests dangerous confirmation for destructive DML when DDL blocking is enabled", () => {
    expect(
      evaluateSqlDangerGuard("DELETE FROM users WHERE id = 1", {
        databaseType: "mysql",
        confirmDangerousSqlExecution: true,
        blockDdlExecution: true,
        isDangerousSql: isDanger,
      }),
    ).toEqual({ action: "confirm" });
  });

  it("falls back to dangerous confirmation or allow when DDL blocking is disabled", () => {
    expect(
      evaluateSqlDangerGuard("DROP TABLE users", {
        databaseType: "mysql",
        confirmDangerousSqlExecution: true,
        blockDdlExecution: false,
        isDangerousSql: isDanger,
      }),
    ).toEqual({ action: "confirm" });

    expect(
      evaluateSqlDangerGuard("CREATE TABLE users (id INT)", {
        databaseType: "mysql",
        confirmDangerousSqlExecution: true,
        blockDdlExecution: false,
        isDangerousSql: isDanger,
      }),
    ).toEqual({ action: "allow" });
  });

  it("allows DDL and dangerous SQL when the parent dangerous-operation toggle is disabled", () => {
    expect(isInteractiveDdlBlockingEnabled(true, true)).toBe(true);
    expect(isInteractiveDdlBlockingEnabled(false, true)).toBe(false);
    expect(isInteractiveDdlBlockingEnabled(true, false)).toBe(false);
    expect(isInteractiveDdlBlockingEnabled(false, false)).toBe(false);

    expect(
      evaluateSqlDangerGuard("DROP TABLE users", {
        databaseType: "mysql",
        confirmDangerousSqlExecution: false,
        blockDdlExecution: true,
        isDangerousSql: isDanger,
      }),
    ).toEqual({ action: "allow" });
  });
});
