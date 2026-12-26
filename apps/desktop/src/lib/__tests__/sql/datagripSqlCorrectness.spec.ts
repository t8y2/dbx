import { describe, expect, it, vi } from "vitest";
import { mysql, postgresql, sqlite } from "sql-formatter";
import { formatDataGripSql, type DataGripDialect } from "@/lib/sql/datagrip";
import { formatSqlText } from "@/lib/sql/sqlFormatter";
import { formatDataGripSqlUsingWorker } from "@/lib/sql/sqlFormatterWorker";
import { DEFAULT_SQL_FORMATTER_SETTINGS, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";

// The DataGrip layout formats inside a module worker. Stub the bridge so formatSqlText's own
// input protection can be asserted without a browser worker.
vi.mock("@/lib/sql/sqlFormatterWorker", () => ({ formatDataGripSqlUsingWorker: vi.fn(async (sql: string) => sql) }));

const settings = { ...DEFAULT_SQL_FORMATTER_SETTINGS, keywordCase: "preserve" as const, tabWidth: 4 as const };

function format(sql: string, overrides: Partial<SqlFormatterSettings> = {}): Promise<string> {
  return formatDialect(sql, "postgres", overrides);
}

async function formatMysql(sql: string): Promise<string> {
  const result = await formatDataGripSql({ sql, dialect: "mysql", dialectOptions: mysql, settings });
  return result.formatted;
}

async function formatDialect(sql: string, dialect: DataGripDialect, overrides: Partial<SqlFormatterSettings> = {}): Promise<string> {
  const dialectOptions = { mysql, postgres: postgresql, sqlite }[dialect];
  const requestSettings = { ...settings, ...overrides };
  const result = await formatDataGripSql({ sql, dialect, dialectOptions, settings: requestSettings });
  const again = await formatDataGripSql({ sql: result.formatted, dialect, dialectOptions, settings: requestSettings });
  expect(again.formatted).toBe(result.formatted);
  return result.formatted;
}

describe("DataGrip literal and comment preservation", () => {
  it("keeps PostgreSQL parameters intact alongside casts and JSON operators", async () => {
    const output = await format("select :userId::int, $1 from events where payload ?| ? and payload ?& :keys;");
    expect(output).toContain(":userId::int, $1");
    expect(output).toContain("payload ?| ?");
    expect(output).toContain("payload ?& :keys");
  });

  it("distinguishes PostgreSQL subtraction after a parameter from geometric operators", async () => {
    const output = await format("select ?-x, ?-?, ?-(1), ?-.5, ?- 1, a ?- b, a ?-| b from t");
    expect(output).toContain("? - x");
    expect(output).toContain("? - ?");
    expect(output).toContain("? - (1)");
    expect(output).toMatch(/\? -\s*\.5/);
    expect(output).toMatch(/\? -\s*1/);
    expect(output).toContain("a ?- b");
    expect(output).toContain("a ?-| b");
  });

  it("keeps dollar-quoted procedure text byte-for-byte", async () => {
    const output = await format("SELECT $msg$BEGIN message END$msg$;");
    expect(output).toContain("$msg$BEGIN message END$msg$");
    expect(Buffer.from(output, "utf8").toString("hex")).toContain("424547494e206d65737361676520454e44");
    expect(output).not.toContain("BEGIN message\nEND");
  });

  it("preserves CRLF inside multiline string literals", async () => {
    const output = await format("SELECT 'one\r\ntwo';");
    expect(output).toContain("'one\r\ntwo'");
    expect(Buffer.from(output, "utf8").toString("hex")).toContain("6f6e650d0a74776f");
    expect(output).not.toContain("'one\ntwo'");
  });

  it.each([
    ["function call", "SELECT coalesce(NULL, 2 -- fallback\n);", /-- fallback\n\);/],
    ["IN list", "SELECT * FROM users WHERE id IN (1, 2 -- two\n);", /-- two\n\);/],
    ["CTE", "WITH x AS (SELECT 1 AS a -- one\n) SELECT * FROM x;", /-- one\n\s*\)\nSELECT/],
  ])("keeps the closing delimiter after a trailing line comment in a %s", async (_name, sql, expected) => {
    expect(await format(sql)).toMatch(expected);
  });

  it("preserves comments around a qualified-name dot", async () => {
    const output = await format("SELECT d. -- field\na FROM (SELECT 1 AS a) d;");
    expect(output).toContain("d. -- field\na");
    expect(output).toContain("FROM (SELECT 1 AS a) d;");
  });

  it("keeps the FROM clause after a trailing comment in a scalar subquery", async () => {
    const output = await format("SELECT * FROM t WHERE x = (SELECT max(y) -- m\nFROM z);");
    expect(output).toMatch(/-- m\n\s*FROM z/);
  });

  it("keeps ELSE and END after a trailing comment in CASE", async () => {
    const output = await format("SELECT CASE WHEN a THEN 1 -- k\nELSE 2 END;");
    expect(output).toMatch(/-- k\n\s*ELSE 2 END/);
  });

  it("keeps a comma after a trailing line comment on the following line", async () => {
    const output = await format("SELECT a -- c1\n, b FROM t;");
    expect(output).toContain("-- c1\n, b");
  });

  it("preserves BETWEEN operand order, including NOT BETWEEN", async () => {
    expect(await format("SELECT 3 BETWEEN 1 AND 4 AS in_range;")).toContain("3 BETWEEN 1 AND 4 AS in_range");
    expect(await format("SELECT 3 NOT BETWEEN 1 AND 4 AS out_range;")).toContain("3 NOT BETWEEN 1 AND 4 AS out_range");
  });

  it("keeps required whitespace between adjacent operators in dense mode", async () => {
    const output = await format("SELECT 1 - -2 AS total;", { denseOperators: true });
    expect(output).toContain("1 - -2 AS total");
    expect(output).not.toContain("1--2");
  });

  it("preserves semantic newlines between adjacent string literals", async () => {
    expect(await format("SELECT 'one'\n 'two' AS combined;")).toMatch(/'one'\n\s*'two' AS combined/);
    expect(await format("SELECT B'101'\n '10' AS combined;")).toMatch(/B'101'\n\s*'10' AS combined/);
  });

  it("keeps commas and newlines inside literals and comments on the MySQL REPLACE INTO line", async () => {
    expect(await formatMysql("replace into t (a, b) values ('x, y', 'p,\nq');")).toContain("into t (a,b) values ('x, y','p,\nq');");
    expect(await formatMysql("replace into t (a, b) -- cols,\nvalues (1, 2);")).toContain("-- cols,\nvalues (1,2);");
    expect(await formatMysql("replace into t (a, b) /* keep, me */ values (1, 2);")).toContain("/* keep, me */");
  });

  it("keeps MySQL DELIMITER blocks byte-for-byte under the DataGrip layout", async () => {
    const worker = vi.mocked(formatDataGripSqlUsingWorker);
    worker.mockClear();
    const routine = ["DELIMITER $$", "CREATE PROCEDURE p()", "BEGIN", "SELECT 1;", "SELECT 2;", "END$$", "DELIMITER ;"].join("\n");
    expect(await formatSqlText(routine, "mysql", { ...settings, layoutStyle: "datagrip" })).toBe(routine);
    expect(worker).toHaveBeenCalledOnce();
    expect(worker.mock.calls[0][0]).not.toContain("CREATE PROCEDURE");
  });
});

describe("DataGrip trigger formatting", () => {
  it("keeps a SQLite trigger declaration together and preserves the body", async () => {
    const output = await formatDialect('CREATE TEMP TRIGGER IF NOT EXISTS "log_items" AFTER UPDATE OF name, status ON "items" WHEN NEW.status > 0 BEGIN INSERT INTO "item_log" (name) VALUES (NEW.name); UPDATE "item_log" SET name = NEW.name WHERE id = NEW.id; END;', "sqlite");

    expect(output).toMatch(/CREATE TEMP TRIGGER IF NOT EXISTS "log_items" AFTER UPDATE OF name, status ON "items" WHEN NEW\.status > 0 BEGIN/);
    expect(output).toContain('INSERT INTO "item_log"');
    expect(output).toContain("VALUES (NEW.name)");
    expect(output).toContain('UPDATE "item_log"');
    expect(output).toContain("WHERE id = NEW.id");
    expect(output).toContain("END;");
  });

  it("keeps a line comment in the SQLite header and formats the SELECT body separately", async () => {
    const output = await formatDialect("CREATE TRIGGER audit AFTER UPDATE ON items -- audit changes\nBEGIN SELECT NEW.id FROM items WHERE id = NEW.id; END;", "sqlite");

    expect(output).toBe("CREATE TRIGGER audit AFTER UPDATE ON items -- audit changes\nBEGIN\nSELECT NEW.id\nFROM items\nWHERE id = NEW.id;\nEND;");
  });

  it("keeps a MySQL DEFINER and row trigger declaration together", async () => {
    const output = await formatDialect("CREATE DEFINER = `root`@`%` TRIGGER tr BEFORE INSERT ON items FOR EACH ROW SET NEW.created_at = CURRENT_TIMESTAMP;", "mysql");

    expect(output).toMatch(/CREATE DEFINER = `root`\s+@`%` TRIGGER tr BEFORE INSERT ON items FOR EACH ROW/);
    expect(output).toContain("SET NEW.created_at=CURRENT_TIMESTAMP;");
  });

  it("preserves PostgreSQL trigger clauses and keyword casing", async () => {
    const output = await formatDialect("create trigger audit_row after insert on items for each row execute function write_audit();", "postgres", { keywordCase: "upper" });

    expect(output).toContain("CREATE TRIGGER audit_row");
    expect(output).toContain("AFTER INSERT ON items FOR EACH ROW");
    expect(output).toMatch(/EXECUTE FUNCTION write_audit\s*\(\)/);
  });

  it("leaves ordinary SELECT clause layout intact", async () => {
    const output = await formatDialect("SELECT id, name FROM items WHERE active = 1 ORDER BY name;", "sqlite");

    expect(output).toContain("SELECT id, name");
    expect(output).toContain("FROM items");
    expect(output).toContain("WHERE active = 1");
    expect(output).toContain("ORDER BY name;");
  });
});

describe("DataGrip formatter named parameters", () => {
  it("accepts colon placeholders with the default settings", async () => {
    const result = await formatDataGripSql({
      sql: "select * from user where id = :id;",
      dialect: "mysql",
      dialectOptions: mysql,
      settings: { ...DEFAULT_SQL_FORMATTER_SETTINGS, keywordCase: "preserve" },
    });
    expect(result.formatted).toContain(":id");
  });
});
