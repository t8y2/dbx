import { expect, it, vi } from "vitest";
import { parseConnectionSections, planConnectionScript } from "@/lib/sql/sqlConnectionDirectives";
import { useMultiDbExecution } from "@/composables/useMultiDbExecution";
import type { ConnectionConfig } from "@/types/database";

const connections = [
  { id: "c1", name: "A", db_type: "mysql", database: "app" },
  { id: "c2", name: "B 两个字", db_type: "mysql", database: "other" },
] as ConnectionConfig[];
const sql = "-- title\r\n-- @dbx connection=A\r\n  SELECT ';';\r\n-- @DBX CONNECTION = B 两个字\r\nUSE tenant; UPDATE t SET x=1;\r\n-- @dbx connection=A\nSELECT 2";
const source = { connectionId: "c1", database: "selected" };

it("routes exact names in source order, preserves offsets and never inherits the editor's database on another connection", () => {
  const plan = planConnectionScript(sql, "mysql", connections, "mysql", source)!;
  expect(plan.error).toBeUndefined();
  expect(plan.steps.map((s) => [s.target.connectionId, s.target.database, s.sql])).toEqual([
    ["c1", "selected", "SELECT ';';"],
    ["c2", "other", "USE tenant; UPDATE t SET x=1;"],
    ["c1", "selected", "SELECT 2"],
  ]);
  for (const step of plan.steps) expect(sql.slice(step.offset, step.offset + step.sql.length)).toBe(step.sql);
});
it("rejects the entire plan for ambiguous, unknown or incompatible destinations", () => {
  for (const configs of [connections.slice(0, 1), [...connections, { ...connections[1]!, id: "duplicate" }], [connections[0]!, { ...connections[1]!, db_type: "postgres" as const }]]) {
    const plan = planConnectionScript(sql, "mysql", configs, "mysql", source)!;
    expect(plan.error).toBeTruthy();
    expect(plan.steps).toEqual([]);
  }
});
it.each([
  "SELECT 1;\n-- @dbx connection=A\nSELECT 2",
  "-- @dbx connection=\n SELECT 1",
  "-- @dbx connection=A\n-- ignored\n-- @dbx connection=B\nSELECT 2",
  "-- @dbx connection=A\n SELECT 1\n-- @dbx connection=B\nSELECT 2",
  "SELECT 1; -- @dbx connection=A\nSELECT 2",
  "-- @dbx connection=A\nSELECT 1;\n-- @dbx connection=B\n;",
  "-- @dbx connection=A\nSELECT (1;\n-- @dbx connection=B\nSELECT 2)",
  "/*! UPDATE t SET a=1 */;\n-- @dbx connection=A\nSELECT 2",
])("rejects dangling, misplaced or incomplete directives in %s", (text) => expect(parseConnectionSections(text)).toBe("invalid"));
it.each([
  ["mysql", "SELECT '-- @dbx connection=A', 2;"],
  ["mysql", "SELECT 1; /*\n-- @dbx connection=A\n*/\nSELECT 2"],
  ["postgres", "SELECT $x$\n-- @dbx connection=A\n$x$;"],
  ["postgres", "/* outer /* inner */\n-- @dbx connection=A\n*/ SELECT 1;"],
  ["oracle", "SELECT q'[a'b\n-- @dbx connection=A\n]' FROM dual"],
  ["sqlserver", "SELECT [a\n-- @dbx connection=A\n]"],
] as const)("ignores fake directives in %s", (dialect, text) => expect(parseConnectionSections(text, dialect)).toBeUndefined());

it.each([true, false])("serializes sections even when parallel fan-out is configured, stopOnError=%s", async (stopOnError) => {
  const steps = planConnectionScript(sql, "mysql", connections, "mysql", source)!.steps;
  const executeTarget = vi.fn(async () => ({ status: "failed" as const, errorMessage: "expected" }));
  const execution = useMultiDbExecution({ executeTarget }, { sourceTabId: "tab" });
  const batch = await execution.start(sql, [], {}, "parallel", { steps, stopOnError });
  expect(batch?.items.map((item) => item.status)).toEqual(stopOnError ? ["failed", "not_executed", "not_executed"] : ["failed", "failed", "failed"]);
  expect(executeTarget).toHaveBeenCalledTimes(stopOnError ? 1 : 3);
});

it("cancels the waiting section using its distinct confirmation scope", async () => {
  const steps = planConnectionScript(sql, "mysql", connections, "mysql", source)!.steps;
  const cancelPending = vi.fn();
  const cancelTarget = vi.fn();
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const executeTarget = vi.fn(async () => {
    await pending;
    return { status: "cancelled" as const };
  });
  const execution = useMultiDbExecution({ executeTarget, cancelPending, cancelTarget }, { sourceTabId: "tab" });
  const result = execution.start(sql, [], {}, "serial", { steps, stopOnError: false });
  await execution.cancel();
  unblock();
  const batch = await result;
  expect(cancelPending).toHaveBeenCalledWith(batch!.items[0]!.id);
  expect(cancelTarget).toHaveBeenCalledWith("tab", batch!.items[0]!.id);
  expect(batch!.items.map((s) => s.status)).toEqual(["cancelled", "not_executed", "not_executed"]);
});

it.each(["", "DELIMITER //\n"])("never reroutes from a stored routine body beginning with %s", (delimiter) => {
  const end = delimiter ? "END//\nDELIMITER ;" : "END;";
  const text = "-- @dbx connection=A\n" + delimiter + "CREATE PROCEDURE p() BEGIN SELECT 1;\n-- @dbx connection=other\nUPDATE x SET y=1; " + end + "\n-- @dbx connection=A\nSELECT 3;";
  expect(parseConnectionSections(text, "mysql")).toBe("invalid");
  const valid = text.replace("-- @dbx connection=other\n", "");
  expect(parseConnectionSections(valid, "mysql")).toHaveLength(2);
});

it("refuses a malformed directive instead of silently reusing the previous connection", () => {
  expect(parseConnectionSections("-- @dbx connection=A\nSELECT 1;\n--@dbx connection=B\nUPDATE x SET y=1;")).toBe("invalid");
});

it("captures a connection change under the same name and id without exposing credentials", () => {
  const original = planConnectionScript(sql, "mysql", connections, "mysql", source)!;
  const next = planConnectionScript(
    sql,
    "mysql",
    connections.map((c) => ({ ...c, host: "other", password: "test-credential" })),
    "mysql",
    source,
  )!;
  expect(next.steps[0]).not.toEqual(original.steps[0]);
  expect(JSON.stringify(next.steps)).not.toContain("test-credential");
});

it.each(["postgres", "oracle"] as const)("keeps the editor selection and carries the other %s connection's configured schema", (db_type) => {
  const configs = connections.map((config, index) => ({ ...config, db_type, default_schema: index ? "REPORTS" : "DEFAULT" }));
  const plan = planConnectionScript(sql, db_type, configs, db_type, { ...source, schema: "SELECTED" })!;
  expect(plan.steps.map((step) => step.target.schema)).toEqual(["SELECTED", "REPORTS", "SELECTED"]);
  expect(
    planConnectionScript(
      sql,
      "mysql",
      connections.map((c) => ({ ...c, default_schema: "ignored" })),
      "mysql",
      source,
    )!.steps[1]!.target.schema,
  ).toBeUndefined();
});

it.each([
  ["sqlserver", "SELECT 1\r\n  Go  "],
  ["sqlserver", "CREATE PROCEDURE p AS BEGIN SELECT 1; END;\nGO"],
  ["oracle", "BEGIN\n  NULL;\nEND;\n /"],
] as const)("accepts a standalone %s batch separator recognized by the statement splitter", (dialect, body) => {
  const script = "-- @dbx connection=A\n" + body + "\n-- section note\n-- @dbx connection=B\nSELECT 2;";
  const sections = parseConnectionSections(script, dialect);
  expect(sections).toEqual([
    { name: "A", sql: body + "\n-- section note", offset: script.indexOf(body) },
    { name: "B", sql: "SELECT 2;", offset: script.indexOf("SELECT 2;") },
  ]);
});

it.each([
  ["sqlserver", "GO"],
  ["sqlserver", "SELECT go"],
  ["sqlserver", "SELECT 'GO'"],
  ["sqlserver", "SELECT 1;\nGO 2"],
  ["oracle", "/"],
  ["oracle", "SELECT amount /"],
  ["mysql", "SELECT 1;\nGO"],
] as const)("refuses an empty or unsupported %s boundary in %s", (dialect, body) => {
  expect(parseConnectionSections("-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;", dialect)).toBe("invalid");
});

it("uses native Oracle routing even when the editor supplies its MySQL highlighting fallback", () => {
  const text = "-- @dbx connection=A\nBEGIN\n  SELECT q'[a'b\n-- @dbx connection=fake\n]' FROM dual;\nEND;\n/\n-- @dbx connection=B 两个字\nSELECT 2 FROM dual;";
  const configs = connections.map((config) => ({ ...config, db_type: "oracle" as const }));
  expect(planConnectionScript(text, "mysql", configs, "oracle", source)!.steps.map((s) => s.name)).toEqual(["A", "B 两个字"]);
});

it.each([
  ["mysql", "mysql", "SELECT $temp$ FROM t;"],
  ["mysql", "mysql", "SELECT a$$ FROM t;"],
  ["mysql", "sqlite", "SELECT a$$ FROM t;"],
  ["mysql", "mysql", "SELECT $$ FROM t;"],
  ["mysql", "mysql", "SELECT a$temp$, ${template} FROM t;"],
  ["mysql", "starrocks", "SELECT $temp$ FROM t;"],
  ["mysql", "doris", "SELECT $temp$ FROM t;"],
  ["mysql", "manticoresearch", "SELECT $temp$ FROM t;"],
  ["mysql", "goldendb", "SELECT $temp$ FROM t;"],
  ["mysql", "gbase", "SELECT $temp$ FROM t;"],
  ["oracle", "oceanbase-oracle", "SELECT t$tag$ FROM t;"],
  ["mysql", "kingbase", "SELECT $temp$ FROM t;"],
  ["mysql", "sqlite", "SELECT $param$;"],
  ["mysql", "turso", "SELECT $param$, '\\';"],
  ["postgres", "postgres", "SELECT t$tag$, 汉$tag$, a🍋$tag$, $1 FROM t;"],
] as const)("keeps a directive after %s identifiers or parameters in %s (%s)", (dialect, databaseType, body) => {
  const text = body + "\n-- @dbx connection=B\n" + body;
  expect(parseConnectionSections(text, dialect, databaseType)).toBe("invalid");
  const script = "-- @dbx connection=A\n" + text;
  expect(parseConnectionSections(script, dialect, databaseType)).toEqual([
    { name: "A", sql: body, offset: script.indexOf(body) },
    { name: "B", sql: body, offset: script.lastIndexOf(body) },
  ]);
});

it.each([
  ["postgres", "$变量$"],
  ["postgres", "$é_1$"],
  ["postgres", "$🍋$"],
  ["postgres", "$$"],
] as const)("keeps directive-shaped data inside %s %s literals", (dialect, tag) => {
  const body = `SELECT ${tag}text;\n-- @dbx connection=fake\n${tag};`;
  expect(parseConnectionSections(body, dialect)).toBeUndefined();
  const script = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(script, dialect)).toEqual([
    { name: "A", sql: body, offset: script.indexOf(body) },
    { name: "B", sql: "SELECT 2;", offset: script.indexOf("SELECT 2;") },
  ]);
});

it("keeps a MySQL dollar delimiter and checks directives inside the routine", () => {
  const body = "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT $temp$ FROM t; END$$\nDELIMITER ;";
  const script = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(script, "mysql")).toHaveLength(2);
  expect(
    parseConnectionSections(
      script.replace(" END$$", () => "\n-- @dbx connection=B\n END$$"),
      "mysql",
    ),
  ).toBe("invalid");
});

it.each([
  ["mysql", "duckdb"],
  ["clickhouse", "clickhouse"],
  ["mysql", "redshift"],
  ["mysql", "questdb"],
  ["oracle", "kingbase"],
  ["postgres", "jdbc"],
] as const)("matches the file parser for tagged strings and identifiers in %s / %s", (dialect, databaseType) => {
  const sql = "-- @dbx connection=A\nSELECT t$tag$ FROM t;\n-- @dbx connection=B\nSELECT $变量$body;\n-- @dbx connection=fake\n$变量$;";
  expect(parseConnectionSections(sql, dialect, databaseType)).toMatchObject([{ name: "A" }, { name: "B" }]);
});

it.each(["duckdb", "highgo", "vastbase", "uxdb", "gbase8c"] as const)("uses %s string rules despite the MySQL highlighting fallback", (databaseType) => {
  for (const body of ["SELECT '\\';", "SELECT E'it\\'s';"]) {
    const script = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\n" + body;
    expect(parseConnectionSections(script, "mysql", databaseType)).toMatchObject([
      { name: "A", sql: body },
      { name: "B", sql: body },
    ]);
  }
});

it.each(["SELECT 'a\\'b';", "SELECT 1; // don't", "SELECT 1; # don't", "SELECT 1; #! don't", "SELECT 1; /* outer /* inner */ don't */"])("keeps ClickHouse directive boundaries after %s", (body) => {
  const script = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(script, "clickhouse", "clickhouse")).toMatchObject([{ name: "A" }, { name: "B" }]);
});

it("keeps the generic scanner's named dollar quotes for a JDBC fallback", () => {
  const sql = "SELECT $body$text;\n-- @dbx connection=fake\n$body$;";
  expect(parseConnectionSections(sql, "mysql", "jdbc")).toBeUndefined();
});

it("rejects a directive inside a SQLite trigger even after an internal semicolon", () => {
  const sql = "-- @dbx connection=A\nCREATE TRIGGER trg AFTER INSERT ON t BEGIN SELECT 1;\n-- @dbx connection=B\nSELECT 2; END;";
  expect(parseConnectionSections(sql, "mysql", "sqlite")).toBe("invalid");
});
