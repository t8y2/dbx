import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { expect, it, vi } from "vitest";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { connectionScriptStatementOptions, hasConnectionScript, parseConnectionSections, planConnectionScript, splitConnectionScriptStatements } from "@/lib/sql/sqlConnectionDirectives";
import { useMultiDbExecution } from "@/composables/useMultiDbExecution";
import type { ConnectionConfig } from "@/types/database";

const connections = [
  { id: "c1", name: "A", db_type: "mysql", database: "app" },
  { id: "c2", name: "B 两个字", db_type: "mysql", database: "other" },
] as ConnectionConfig[];
const sql = "-- title\r\n-- @dbx connection=A\r\n  SELECT ';';\r\n-- @DBX CONNECTION = B 两个字\r\nUSE tenant; UPDATE t SET x=1;\r\n-- @dbx connection=A\nSELECT 2";
const source = { connectionId: "c1", database: "selected" };

it.each(["\r", "\r\n", "\n"])("preserves routed statement data and offsets after a comment ending with %j", (newline) => {
  const second = "SELECT 'a\rb'";
  const text = ["-- @dbx connection=A", "SELECT 1;", "-- note", second + ";", "-- @dbx connection=B 两个字", "SELECT 3;"].join(newline);
  const plan = planConnectionScript(text, "mysql", connections, "mysql", source)!;
  expect(plan.steps.map((step) => step.name)).toEqual(["A", "B 两个字"]);
  const step = plan.steps[0]!;
  const statements = splitConnectionScriptStatements(step.sql, connections[0]!, step.target.database);
  expect(statements.map((statement) => statement.sql)).toEqual(["SELECT 1", second]);
  expect(statements.map(({ from, to }) => text.slice(step.offset + from, step.offset + to))).toEqual(["SELECT 1", second]);
  expect(plan.steps[1]!.offset).toBe(text.indexOf("SELECT 3"));
});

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
  ["mysql", "firebird", "SELECT col$tag$ FROM t;"],
  ["mysql", "db2", "SELECT a#t FROM t;"],
  ["mysql", "saphana", "SELECT * FROM #temp;"],
  ["mysql", "jdbc", "SELECT x#$tag$ FROM t;"],
  ["oracle", "oracle", "SELECT 1 AS col$tag$ FROM dual;"],
  ["mysql", "dameng", "SELECT 1 AS 列$tag$ FROM dual;"],
  ["sqlserver", "sqlserver", "SELECT 1 AS col$$;"],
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

it("matches the file scanner's numeric dollar-tag boundaries for generic JDBC and PostgreSQL", () => {
  const text = "SELECT $1$a;b$1$; SELECT 2;";
  const script = "-- @dbx connection=A\nSELECT $1$a;\n-- @dbx connection=B\nb$1$;";
  const jdbc = { ...connections[0]!, db_type: "jdbc" as const };
  const postgres = { ...connections[0]!, db_type: "postgres" as const };
  expect(splitConnectionScriptStatements(text, jdbc, "app")).toHaveLength(2);
  expect(splitConnectionScriptStatements(text, postgres, "app")).toHaveLength(3);
  expect(parseConnectionSections(script, "mysql", "jdbc")).toMatchObject([{ name: "A" }]);
  expect(parseConnectionSections(script, "postgres", "postgres")).toMatchObject([{ name: "A" }, { name: "B" }]);
});

it("rejects a directive inside a SQLite trigger even after an internal semicolon", () => {
  const sql = "-- @dbx connection=A\nCREATE TRIGGER trg AFTER INSERT ON t BEGIN SELECT 1;\n-- @dbx connection=B\nSELECT 2; END;";
  expect(parseConnectionSections(sql, "mysql", "sqlite")).toBe("invalid");
});

it.each(["firebird", "dameng", "yashandb", "oscar", "xugu", "argo", "transwarp", "oracle", "oceanbase-oracle", "sqlite", "sqlserver"] as const)("routes the update following a literal trailing backslash to the next %s connection", (db_type) => {
  const first = "UPDATE t SET p='C:\\dir\\';";
  const second = "UPDATE t SET p='other';";
  const script = "-- @dbx connection=A\r\n" + first + "\r\n-- @dbx connection=B 两个字\r\n" + second;
  const configs = connections.map((c) => ({ ...c, db_type }));
  const plan = planConnectionScript(script, db_type === "sqlserver" ? "sqlserver" : "mysql", configs, db_type, source)!;
  expect(plan.steps.map(({ target, sql, offset }) => [target.connectionId, sql, offset])).toEqual([
    ["c1", first, script.indexOf(first)],
    ["c2", second, script.indexOf(second)],
  ]);
});

it.each(["dameng", "yashandb", "oscar", "xugu", "argo", "transwarp", "gaussdb", "opengauss"] as const)("keeps quoted data and slash-terminated blocks intact on %s", (db) => {
  const dialect = db === "gaussdb" || db === "opengauss" ? "postgres" : "mysql";
  const body = "BEGIN\n SELECT q'[it's;\n-- @dbx connection=fake\n]' FROM dual;\nEND;\n/";
  const text = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(text, dialect, db)).toMatchObject([{ name: "A", sql: body }, { name: "B" }]);
});

it.each([
  ["mysql", "firebird", "EXECUTE BLOCK AS BEGIN"],
  ["mysql", "saphana", "DO BEGIN"],
  ["postgres", "gaussdb", "BEGIN"],
  ["postgres", "opengauss", "BEGIN"],
] as const)("rejects a connection change inside a %s / %s block", (dialect, db, open) => {
  const text = "-- @dbx connection=A\n" + open + " UPDATE t SET x=1;\n-- @dbx connection=B\nUPDATE t SET x=2; END;";
  expect(parseConnectionSections(text, dialect, db)).toBe("invalid");
});

it.each([
  ["mysql", "mysql", 'SELECT "a\\"b";'],
  ["clickhouse", "clickhouse", 'SELECT "a\\"b";'],
  ["mysql", "mysql", "SELECT 'it\\'s';"],
  ["mysql", "mysql", "SELECT 1; # don't"],
  ["mysql", "doris", "SELECT 1; # don't"],
  ["mysql", "db2", "SELECT 1; /* outer /* inner */ don't */"],
  ["mysql", "influxdb3", "SELECT 1; /* outer /* inner */ don't */"],
  ["oracle", "kingbase", "SELECT E'it\\'s';"],
  ["oracle", "kingbase", "SELECT 1; /* outer /* inner */ don't */"],
] as const)("uses the same string and comment rules in both %s / %s scans for %s", (dialect, db, body) => {
  const text = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(text, dialect, db)).toMatchObject([{ name: "A", sql: body }, { name: "B" }]);
});

it("prevents a Kingbase script from mixing compatibility modes or reusing a preview after a mode change", () => {
  const configs = (modes: string[]) => connections.map((c, i) => ({ ...c, db_type: "kingbase" as const, database_info: { compatibilityMode: modes[i] } }));
  expect(planConnectionScript(sql, "mysql", configs(["mysql", "pg"]), "kingbase", source)?.error).toBe("multiDbExecute.targetTypeMismatch");
  const first = planConnectionScript(sql, "postgres", configs(["pg", "postgresql"]), "kingbase", source)!;
  const second = planConnectionScript(sql, "mysql", configs(["mysql", "mysql"]), "kingbase", source)!;
  expect(first.steps[0]!.identity).not.toBe(second.steps[0]!.identity);
});

it("uses the database selected for each openGauss connection to check mode compatibility", () => {
  const configs = connections.map((c) => ({ ...c, db_type: "opengauss" as const }));
  const script = "-- @dbx connection=A\nSELECT 1;\n-- @dbx connection=B 两个字\nSELECT 2;";
  const lookup = (id: string, database: string) => (id === "c1" && database === "selected" ? "A" : "PG");
  expect(planConnectionScript(script, "postgres", configs, "opengauss", source, lookup)?.error).toBe("multiDbExecute.targetTypeMismatch");
  expect(planConnectionScript(script, "postgres", configs, "opengauss", source, () => "PG")?.steps).toHaveLength(2);
});

it("leaves directive-like text inside a Firebird alternative quote on the original connection", () => {
  const body = "SELECT q'[it's;\n-- @dbx connection=fake\n]' FROM RDB$DATABASE;";
  const text = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(text, "mysql", "firebird")).toMatchObject([{ name: "A", sql: body }, { name: "B" }]);
});

it.each([
  ["dm", ""],
  ["dm6-custom", "__DBX_SAVED_CREDENTIAL__:url"],
])("keeps %s blocks together in both preview and execution when JDBC uses a fallback highlighter", (driver_profile, connection_string) => {
  const config: ConnectionConfig = { ...connections[0]!, db_type: "jdbc", driver_profile, connection_string };
  const body = "BEGIN\n UPDATE t SET a=1;\n UPDATE t SET b=2;\nEND;\n/\nSELECT 1 FROM dual;";
  const preview = splitConnectionScriptStatements(body, config, "app");
  expect(preview).toHaveLength(2);
  const options = { syntaxDialect: "mysql" as const, ...connectionScriptStatementOptions(config, "app") };
  expect(splitSqlStatementRanges(body, effectiveDatabaseTypeForConnection(config), options)).toEqual(preview);
});

it.each([
  ["dm", "jdbc:h2:mem:dameng", "", 3],
  ["dameng", "jdbc:proxy:test", "", 1],
  ["custom", "jdbc:proxy:test", "dm.jdbc.driver.DmDriver", 1],
  ["custom", "jdbc:DM8://localhost:5236", "", 1],
] as const)("uses driver evidence for %s / %s / %s when splitting blocks", (driver_profile, connection_string, jdbc_driver_class, count) => {
  const config = { ...connections[0]!, db_type: "jdbc" as const, driver_profile, connection_string, jdbc_driver_class };
  expect(splitConnectionScriptStatements("BEGIN x := 1; y := 2; END;", config, "app")).toHaveLength(count);
});

it.each(["dm", "dm6-custom"])("uses the %s driver profile for JDBC files with no visible URL", (driver_profile) => {
  const configs = connections.map((c) => ({ ...c, db_type: "jdbc" as const, driver_profile }));
  const text = "-- @dbx connection=A\nSELECT '\\';\n-- @dbx connection=B 两个字\nSELECT 2;";
  expect(planConnectionScript(text, "mysql", configs, "jdbc", source)?.steps.map((s) => s.target.connectionId)).toEqual(["c1", "c2"]);
});

it("distinguishes ASE metadata from a generic JDBC profile when planning and revalidating a script", () => {
  const configs = (products: string[]) => connections.map((c, i) => ({ ...c, db_type: "jdbc" as const, driver_profile: "custom", database_info: { productName: products[i] } }));
  const ase = "SAP ASE";
  const go = "-- @dbx connection=A\nSELECT 1;\nGO\n-- @dbx connection=B 两个字\nSELECT 2;";
  expect(planConnectionScript(go, "sqlserver", configs([ase, ase]), "jdbc", source)?.steps).toHaveLength(2);
  expect(planConnectionScript(go, "sqlserver", configs(["Unknown", "Unknown"]), "jdbc", source)?.error).toBe("multiDbExecute.scriptInvalid");
  expect(planConnectionScript(sql, "sqlserver", configs([ase, "Unknown"]), "jdbc", source)?.error).toBe("multiDbExecute.targetTypeMismatch");
  const first = planConnectionScript(sql, "sqlserver", configs([ase, ase]), "jdbc", source)!;
  const second = planConnectionScript(sql, "mysql", configs(["Unknown", "Unknown"]), "jdbc", source)!;
  expect(first.steps[0]!.identity).not.toBe(second.steps[0]!.identity);
});

it("keeps the PostgreSQL string boundary when the JDBC URL uses H2", () => {
  const configs = connections.map((c) => ({ ...c, db_type: "jdbc" as const, driver_profile: "postgres", connection_string: "jdbc:h2:mem:test" }));
  const text = "-- @dbx connection=A\nUPDATE t SET p='C:\\dir\\';\n-- @dbx connection=B 两个字\nSELECT 2;";
  const profile = effectiveDatabaseTypeForConnection(configs[0]);
  expect(profile).toBe("postgres");
  expect(hasConnectionScript(text, configs[0])).toBe(true);
  expect(planConnectionScript(text, "postgres", configs, profile, source)?.steps.map((s) => s.target.connectionId)).toEqual(["c1", "c2"]);
});

it.each(["SELECT 1--1;", "SELECT 1--'1\n';"])("keeps a real target change after MySQL subtraction in %s", (body) => {
  const text = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B 两个字\nUPDATE t SET x=1;";
  expect(hasConnectionScript(text.slice(text.indexOf("SELECT")), connections[0])).toBe(true);
  expect(planConnectionScript(text, "mysql", connections, "mysql", source)?.steps).toMatchObject([
    { target: { connectionId: "c1" }, sql: body },
    { target: { connectionId: "c2" }, sql: "UPDATE t SET x=1;" },
  ]);
});

it("rejects unspaced MySQL directives outside literals only", () => {
  expect(parseConnectionSections("--@dbx connection=A\nSELECT 1;", "mysql", "mysql")).toBe("invalid");
  expect(parseConnectionSections("SELECT '--@dbx connection=A';", "mysql", "mysql")).toBeUndefined();
});

it.each([{ db_type: "gbase" }, { db_type: "jdbc", connection_string: "jdbc:gbase://server/db" }] as const)("preserves a target change after a GBase hash comment on $db_type", (config) => {
  const configs = connections.map((connection) => ({ ...connection, ...config }));
  const text = "-- @dbx connection=A\nSELECT 1; # it's a comment\n-- @dbx connection=B 两个字\nUPDATE t SET x=1;";
  expect(hasConnectionScript(text.slice(text.indexOf("SELECT")), configs[0])).toBe(true);
  expect(planConnectionScript(text, "mysql", configs, effectiveDatabaseTypeForConnection(configs[0]), source)?.steps.map((s) => s.target.connectionId)).toEqual(["c1", "c2"]);
});

it("uses SQL Server path quoting for a class-only jTDS connection", () => {
  const configs = connections.map((connection) => ({ ...connection, db_type: "jdbc" as const, jdbc_driver_class: "net.sourceforge.jtds.jdbc.Driver" }));
  const text = "-- @dbx connection=A\nSELECT 'C:\\temp\\';\n-- @dbx connection=B 两个字\nUPDATE t SET x=1;";
  expect(hasConnectionScript(text.slice(text.indexOf("SELECT")), configs[0])).toBe(true);
  expect(planConnectionScript(text, "sqlserver", configs, effectiveDatabaseTypeForConnection(configs[0]), source)?.steps.map((s) => s.target.connectionId)).toEqual(["c1", "c2"]);
});

it.each([
  ["postgres", "postgres", "SELECT ARRAY[']'];"],
  ["mysql", "duckdb", "SELECT [']'];"],
  ["clickhouse", "clickhouse", "SELECT [']'];"],
  ["mysql", "doris", "SELECT [']'];"],
  ["mysql", "starrocks", "SELECT [']'];"],
  ["mysql", "iris", "SELECT 1 FROM t WHERE name [ 'DBX';"],
  ["mysql", "trino", "SELECT ARRAY[']'];"],
  ["mysql", "prestosql", "SELECT ARRAY[']'];"],
  ["mysql", "bigquery", "SELECT [']'];"],
  ["mysql", "spanner", "SELECT ARRAY[']'];"],
  ["mysql", "hive", "SELECT a[']'] FROM t;"],
  ["mysql", "spark", "SELECT a[']'] FROM t;"],
  ["mysql", "snowflake", "SELECT [']'];"],
  ["mysql", "cassandra", "SELECT a[']'] FROM t;"],
  ["mysql", "jdbc", "SELECT ARRAY[']'];"],
] as const)("keeps the next directive after non-identifier brackets in %s / %s", (dialect, databaseType, body) => {
  const script = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nUPDATE t SET x=1;";
  expect(parseConnectionSections(script, dialect, databaseType)).toMatchObject([
    { name: "A", sql: body },
    { name: "B", sql: "UPDATE t SET x=1;" },
  ]);
});

it.each(["SELECT 1--1;", "SELECT 1--'1\n';", "SELECT 1--1; SELECT 2--2;", "SELECT 1; -- END;\nSELECT 2;"])("keeps a MySQL procedure intact before changing targets after %s", (statement) => {
  const routine = "CREATE PROCEDURE p() BEGIN " + statement + " END;";
  const text = "-- @dbx connection=A\n" + routine + "\n-- @dbx connection=B 两个字\nUPDATE t SET x=1;";
  expect(planConnectionScript(text, "mysql", connections, "mysql", source)?.steps).toMatchObject([
    { target: { connectionId: "c1" }, sql: routine },
    { target: { connectionId: "c2" }, sql: "UPDATE t SET x=1;" },
  ]);
});

it("rejects a target change inside a MySQL procedure after subtraction", () => {
  const text = "-- @dbx connection=A\nCREATE PROCEDURE p() BEGIN SELECT 1--1;\n-- @dbx connection=B\nUPDATE t SET x=1; END;";
  expect(parseConnectionSections(text, "mysql", "mysql")).toBe("invalid");
});

it.each(["sqlite", "rqlite", "turso", "cloudflare-d1", "access", "sqlserver"] as const)("ignores directive text inside a %s bracketed identifier", (dbType) => {
  const body = "SELECT [a\n-- @dbx connection=hidden\n];";
  const sql = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(sql, "mysql", dbType)).toMatchObject([{ name: "A", sql: body }, { name: "B" }]);
});

it("keeps SQL Server escaped brackets quoted in both scans", () => {
  const body = "SELECT [a]]it's\n-- @dbx connection=hidden\n];";
  const sql = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(sql, "sqlserver", "jdbc")).toMatchObject([{ name: "A", sql: body }, { name: "B" }]);
});

it.each(["sqlserver", "clickhouse", "db2", "influxdb3", "duckdb", "redshift", "questdb"] as const)("keeps a nested %s block comment in its original section and routes the next real marker", (db) => {
  const body = "SELECT 1; /* outer /* inner */\n-- @dbx connection=hidden\n*/";
  const sql = "-- @dbx connection=A\n" + body + "\n-- @dbx connection=B\nSELECT 2;";
  expect(parseConnectionSections(sql, "mysql", db)).toEqual([
    { name: "A", sql: body, offset: sql.indexOf(body) },
    { name: "B", sql: "SELECT 2;", offset: sql.indexOf("SELECT 2;") },
  ]);
});

it("routes a SQL Server module after batch comments without allowing a marker inside the module", () => {
  const first = "SELECT [x]];\n-- @dbx connection=hidden\nGO\n] FROM t\nGO\n-- next batch";
  const moduleSql = "CREATE OR ALTER PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END;\nGO";
  const sql = "-- @dbx connection=A\n" + first + "\n-- @dbx connection=B\n" + moduleSql;
  expect(parseConnectionSections(sql, "sqlserver")).toEqual([
    { name: "A", sql: first, offset: sql.indexOf(first) },
    { name: "B", sql: moduleSql, offset: sql.indexOf(moduleSql) },
  ]);
  expect(parseConnectionSections(sql.replace("SELECT 1; ", "SELECT 1;\n-- @dbx connection=A\n"), "sqlserver")).toBe("invalid");
});

it("rejects a target change inside an unfinished Trino array", () => {
  expect(parseConnectionSections("-- @dbx connection=A\nSELECT ARRAY[1;\n-- @dbx connection=B\nSELECT 2;", "mysql", "trino")).toBe("invalid");
});
