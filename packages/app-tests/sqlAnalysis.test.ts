import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  allEditableColumnsWriteable,
  allPrimaryKeysPresent,
  analyzeEditableQuery,
  analyzeEditableQueryEditability,
  analyzeSelectStructureForDisplay,
  hasTopLevelKeyword,
  isBinaryType,
  queryEditabilityMessageKey,
  resolveMetadataColumnName,
  sourceColumnsForResult,
} from "../../apps/desktop/src/lib/sql/sqlAnalysis.ts";

test("recognizes a simple single-table SELECT as editable", () => {
  const result = analyzeEditableQueryEditability("select id, name from public.users where active = true order by id");

  assert.equal(result.editable, true);
  assert.equal(result.analysis.schema, "public");
  assert.equal(result.analysis.tableName, "users");
  assert.equal(result.analysis.selectStar, false);
  assert.deepEqual(result.analysis.columns, [
    { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
    { sourceName: "name", sourceNameQuoted: false, resultName: "name", expression: "name" },
  ]);
});

test("recognizes quoted table names and table aliases", () => {
  const result = analyzeEditableQueryEditability('SELECT u."id", u."full name" FROM "app schema"."user table" AS u');

  assert.equal(result.editable, true);
  assert.equal(result.analysis.schema, "app schema");
  assert.equal(result.analysis.tableName, "user table");
  assert.equal(result.analysis.tableAlias, "u");
  assert.deepEqual(result.analysis.columns, [
    { sourceName: "id", sourceNameQuoted: true, sourceQualifier: "u", sourceKey: "u:0", resultName: "id", resultNameQuoted: true, expression: 'u."id"' },
    { sourceName: "full name", sourceNameQuoted: true, sourceQualifier: "u", sourceKey: "u:0", resultName: "full name", resultNameQuoted: true, expression: 'u."full name"' },
  ]);
});

test("keeps the legacy analyzer API for editable SELECT queries", () => {
  const analysis = analyzeEditableQuery("select * from users");
  assert.ok(analysis);
  assert.equal(analysis.tableName, "users");
  assert.equal(analysis.selectStar, true);
  assert.deepEqual(analysis.columns, []);
});

test("recognizes top-level SQL set operations as read-only", () => {
  for (const operator of ["UNION", "INTERSECT", "EXCEPT", "MINUS"]) {
    const sql = `SELECT id FROM users ${operator} SELECT id FROM archived_users`;

    assert.deepEqual(analyzeEditableQueryEditability(sql), { editable: false, reason: "set-operation" }, operator);
  }
});

test("ignores MINUS in strings, comments, and nested queries", () => {
  for (const sql of ["SELECT id, 'MINUS' AS operation FROM users", "SELECT id FROM users -- MINUS\nWHERE active = 1", "SELECT id FROM users /* MINUS */ WHERE active = 1", "SELECT * FROM users WHERE id IN (SELECT id FROM archived_users MINUS SELECT id FROM blocked_users)"]) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, true, sql);
    assert.equal(result.analysis.tableName, "users", sql);
  }
});

test("ignores semicolons inside literals, identifiers, and comments", () => {
  for (const sql of [
    "SELECT c.* FROM CONTAINER c WHERE c.CONTAINERNAME = '00390360;081111'",
    "SELECT c.* FROM CONTAINER c WHERE c.CONTAINERNAME = '00390360;081111';",
    "SELECT * FROM users WHERE name = 'a;b'  ",
    'SELECT * FROM "weird;name"',
    "SELECT * FROM `weird;name`",
    "SELECT * FROM [weird;name]",
    "SELECT * FROM users -- keep; going\nWHERE active = 1",
    "SELECT * FROM users /* keep; going */ WHERE active = 1",
  ]) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, true, sql);
  }

  const issue = analyzeEditableQueryEditability("SELECT c.*  FROM CONTAINER c WHERE c.CONTAINERNAME = '00390360;081111';");
  assert.equal(issue.editable, true);
  assert.equal(issue.analysis.tableName, "CONTAINER");
  assert.equal(issue.analysis.tableAlias, "c");
  assert.equal(issue.analysis.selectStar, true);

  const display = analyzeSelectStructureForDisplay("SELECT c.* FROM CONTAINER c WHERE c.CONTAINERNAME = '00390360;081111';");
  assert.ok(display);
  assert.equal(display.tableName, "CONTAINER");
  assert.equal(display.tableAlias, "c");
});

test("treats top-level semicolons as a complex source", () => {
  for (const sql of ["SELECT * FROM users; SELECT * FROM orders", "SELECT * FROM users WHERE name = 'a;b'; SELECT 1"]) {
    assert.deepEqual(analyzeEditableQueryEditability(sql), { editable: false, reason: "complex-source" }, sql);
    assert.equal(analyzeSelectStructureForDisplay(sql), null, sql);
  }
});

test("recognizes Oracle FOR UPDATE variants without treating FOR as an alias", () => {
  for (const sql of [
    "SELECT * FROM employees FOR UPDATE",
    "SELECT * FROM employees FOR UPDATE NOWAIT",
    "SELECT * FROM employees FOR UPDATE SKIP LOCKED",
    "SELECT * FROM employees FOR UPDATE OF salary, department_id WAIT 5",
    "SELECT * FROM employees WHERE department_id = 10 ORDER BY employee_id FOR UPDATE OF salary NOWAIT",
  ]) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, true, sql);
    assert.equal(result.analysis.tableName, "employees", sql);
    assert.equal(result.analysis.tableAlias, undefined, sql);
    assert.equal(result.analysis.selectStar, true, sql);
  }

  const aliased = analyzeEditableQueryEditability("SELECT e.employee_id, e.salary FROM employees e FOR UPDATE OF e.salary SKIP LOCKED");
  assert.equal(aliased.editable, true);
  assert.equal(aliased.analysis.tableAlias, "e");
});

test("keeps explicit read-only and output FOR clauses non-editable", () => {
  for (const sql of ["SELECT * FROM employees FOR READ ONLY", "SELECT * FROM employees FOR FETCH ONLY", "SELECT * FROM employees FOR JSON"]) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, false, sql);
    assert.equal(result.reason, "complex-source", sql);
  }
});

test("recognizes PostgreSQL row-lock FOR variants", () => {
  for (const sql of ["SELECT * FROM jobs FOR SHARE", "SELECT * FROM jobs FOR NO KEY UPDATE SKIP LOCKED", "SELECT * FROM jobs FOR KEY SHARE NOWAIT"]) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, true, sql);
    assert.equal(result.analysis.tableName, "jobs", sql);
    assert.equal(result.analysis.tableAlias, undefined, sql);
  }
});

test("maps joined query source columns for column-level editing", () => {
  const result = analyzeEditableQueryEditability("select u.id as user_id, u.name, o.total from users u join orders o on o.user_id = u.id");

  assert.equal(result.editable, true);
  assert.equal(result.analysis.multiSource, true);
  assert.equal(result.analysis.allowInsertDelete, false);
  assert.deepEqual(
    result.analysis.sources?.map((source) => ({ key: source.key, tableName: source.tableName, alias: source.alias })),
    [
      { key: "u:0", tableName: "users", alias: "u" },
      { key: "o:1", tableName: "orders", alias: "o" },
    ],
  );
  assert.deepEqual(result.analysis.columns, [
    { sourceName: "id", sourceNameQuoted: false, sourceQualifier: "u", sourceKey: "u:0", resultName: "user_id", expression: "u.id" },
    { sourceName: "name", sourceNameQuoted: false, sourceQualifier: "u", sourceKey: "u:0", resultName: "name", expression: "u.name" },
    { sourceName: "total", sourceNameQuoted: false, sourceQualifier: "o", sourceKey: "o:1", resultName: "total", expression: "o.total" },
  ]);
  assert.equal(allPrimaryKeysPresent(["id"], ["user_id", "name", "total"], result.analysis, "u:0"), true);
  assert.deepEqual(sourceColumnsForResult(result.analysis, ["user_id", "name", "total"], "u:0"), ["id", "name", undefined]);
});

test("recognizes single-table explicit columns mixed with alias star", () => {
  const result = analyzeEditableQueryEditability("select t.create_date, t.* from tt_kd_material_container_sap t where t.order_no = 'KD2607071336' order by t.create_date desc");

  assert.equal(result.editable, true);
  assert.equal(result.analysis.tableName, "tt_kd_material_container_sap");
  assert.equal(result.analysis.tableAlias, "t");
  assert.deepEqual(result.analysis.columns, [
    { sourceName: "create_date", sourceNameQuoted: false, sourceQualifier: "t", sourceKey: "t:0", resultName: "create_date", expression: "t.create_date" },
    { star: true, sourceQualifier: "t", sourceKey: "t:0", resultName: "*", expression: "t.*" },
  ]);
});

test("treats DISTINCT single-table projections as update-only", () => {
  const result = analyzeEditableQueryEditability("select distinct id, name from users");

  assert.equal(result.editable, true);
  assert.equal(result.analysis.distinct, true);
  assert.equal(result.analysis.allowInsert, false);
  assert.equal(result.analysis.allowInsertDelete, false);
  assert.deepEqual(result.analysis.columns, [
    { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
    { sourceName: "name", sourceNameQuoted: false, resultName: "name", expression: "name" },
  ]);
});

test("maps a DISTINCT qualified star to one joined source", () => {
  const result = analyzeEditableQueryEditability(`select distinct t4.*
    from TASK_CHECK_BASE t1
    left join TASK_FORMULATE_EXECUTE t20 on t1.EXECUTE_UID = t20.EXECUTE_UID
    left join TASK_FORMULATE_BASE t40 on t20.FORMULATE_UID = t40.FORMULATE_UID
    left join TASK_EXECUTE_FORM t30 on t20.EXECUTE_UID = t30.EXECUTE_UID
    left join TASK_CHECK_ORG t2 on t1.TASK_ID = t2.TASK_ID
    left join TASK_CHECK_ORG_INNER_DEPT t3 on t2.TASK_ORG_ID = t3.TASK_ORG_ID
    left join TASK_CHECK_ENT t4 on t1.TASK_ID = t4.TASK_ID
    left join TASK_EXECUTE_OBJ_ENT t44 on t1.EXECUTE_UID = t44.EXECUTE_UID
    left join TASK_CHECK_DEPT_RESULT t5 on t4.TASK_ID = t5.TASK_ID and t4.TASK_ENT_ID = t5.TASK_ENT_ID
    left join TASK_EXECUTE_PERSON_AGENT t6 on t1.EXECUTE_UID = t6.EXECUTE_UID`);

  assert.equal(result.editable, true);
  assert.equal(result.analysis.distinct, true);
  assert.equal(result.analysis.multiSource, true);
  assert.equal(result.analysis.allowInsert, false);
  assert.equal(result.analysis.allowInsertDelete, false);
  assert.equal(result.analysis.sources?.length, 10);
  assert.deepEqual(result.analysis.columns, [{ star: true, sourceQualifier: "t4", sourceKey: "t4:6", resultName: "*", expression: "t4.*" }]);
});

test("keeps ambiguous DISTINCT projections read-only", () => {
  assert.deepEqual(analyzeEditableQueryEditability("select distinct * from users u join orders o on o.user_id = u.id"), {
    editable: false,
    reason: "complex-source",
  });
  assert.deepEqual(analyzeEditableQueryEditability("select distinct on (user_id) id, user_id from orders order by user_id, id desc"), {
    editable: false,
    reason: "aggregation",
  });
});

test("reports DuckDB external file scans as read-only external sources", () => {
  const result = analyzeEditableQueryEditability("SELECT * FROM '/tmp/duckdb_excel_extension_test.xlsx'");

  assert.deepEqual(result, {
    editable: false,
    reason: "external-source",
  });
  assert.equal(queryEditabilityMessageKey(result.reason), "grid.queryEditUnsupported.external-source");
});

test("reports computed result columns as unsafe to edit", () => {
  const result = analyzeEditableQueryEditability("select id, count(*) as total from users group by id");

  assert.deepEqual(result, {
    editable: false,
    reason: "aggregation",
  });
});

test("keeps single-table expression columns while mapping writable source columns", () => {
  const result = analyzeEditableQueryEditability("select iso3, year, country_name, ihli / gdp_pc as score from ihli_data");

  assert.equal(result.editable, true);
  assert.deepEqual(result.analysis.columns, [
    { sourceName: "iso3", sourceNameQuoted: false, resultName: "iso3", expression: "iso3" },
    { sourceName: "year", sourceNameQuoted: false, resultName: "year", expression: "year" },
    { sourceName: "country_name", sourceNameQuoted: false, resultName: "country_name", expression: "country_name" },
    { sourceName: undefined, sourceNameQuoted: false, resultName: "score", expression: "ihli / gdp_pc" },
  ]);
  assert.equal(allPrimaryKeysPresent(["iso3", "year"], ["iso3", "year", "country_name", "score"], result.analysis), true);
  assert.equal(allEditableColumnsWriteable(result.analysis, ["iso3", "year", "country_name", "score"]), true);
});

test("accepts aliased primary key source columns for row identity", () => {
  const analysis = analyzeEditableQuery("select id as user_id, name from users");

  assert.ok(analysis);
  assert.equal(allPrimaryKeysPresent(["id"], ["user_id", "name"], analysis), true);
  assert.equal(allEditableColumnsWriteable(analysis, ["user_id", "name"]), true);
  assert.equal(allPrimaryKeysPresent(["id"], ["id", "name"], analyzeEditableQuery("select id, name from users")!), true);
});

test("accepts unquoted Unicode aliases in editable MySQL and SQL Server queries", () => {
  for (const sql of ["SELECT Guid, FDeleted AS 禁用, IsAuditing AS 审核 FROM xy.dbo.GL_CUSTOM WHERE TJBH=\n24049", "SELECT Guid, FDeleted AS 禁用, IsAuditing AS 审核 FROM xy.GL_CUSTOM WHERE TJBH=24049"]) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, true, sql);
    assert.deepEqual(result.analysis.columns, [
      { sourceName: "Guid", sourceNameQuoted: false, resultName: "Guid", expression: "Guid" },
      { sourceName: "FDeleted", sourceNameQuoted: false, resultName: "禁用", expression: "FDeleted" },
      { sourceName: "IsAuditing", sourceNameQuoted: false, resultName: "审核", expression: "IsAuditing" },
    ]);
  }

  const computed = analyzeEditableQueryEditability("SELECT Guid, FDeleted AS 禁用, CASE WHEN IsAuditing = 1 THEN 1 ELSE 0 END AS 审核状态 FROM xy.dbo.GL_CUSTOM");
  assert.equal(computed.editable, true);
  assert.deepEqual(computed.analysis.columns[2], {
    sourceName: undefined,
    sourceNameQuoted: false,
    resultName: "审核状态",
    expression: "CASE WHEN IsAuditing = 1 THEN 1 ELSE 0 END",
  });
});

test("accepts MySQL string-quoted column aliases", () => {
  for (const [sql, resultName] of [
    ["SELECT id, report_type '计划类型' FROM biz_work_log", "计划类型"],
    ["SELECT id, report_type AS '计划类型' FROM biz_work_log", "计划类型"],
    ["SELECT id, report_type '计划''类型' FROM biz_work_log", "计划'类型"],
    ["SELECT id, report_type AS '计划''类型' FROM biz_work_log", "计划'类型"],
  ] as const) {
    const result = analyzeEditableQueryEditability(sql);

    assert.equal(result.editable, true, sql);
    assert.deepEqual(result.analysis.columns, [
      { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
      { sourceName: "report_type", sourceNameQuoted: false, resultName, resultNameQuoted: true, expression: "report_type" },
    ]);
    assert.deepEqual(sourceColumnsForResult(result.analysis, ["id", resultName]), ["id", "report_type"], sql);
    assert.equal(allPrimaryKeysPresent(["id"], ["id", resultName], result.analysis), true, sql);
    assert.equal(allEditableColumnsWriteable(result.analysis, ["id", resultName]), true, sql);
  }
});

test("keeps string literals computed and rejects malformed string aliases", () => {
  for (const sql of ["SELECT id, report_type '计划类型 FROM biz_work_log", "SELECT id, report_type '计划类型' trailing FROM biz_work_log"]) {
    assert.equal(analyzeEditableQueryEditability(sql).editable, false, sql);
  }

  for (const sql of ["SELECT id, 'constant' '固定值' FROM biz_work_log", "SELECT id, 'constant' AS '固定值' FROM biz_work_log"]) {
    const computed = analyzeEditableQueryEditability(sql);
    assert.equal(computed.editable, true, sql);
    assert.deepEqual(computed.analysis.columns[1], {
      sourceName: undefined,
      sourceNameQuoted: false,
      resultName: "固定值",
      resultNameQuoted: true,
      expression: "'constant'",
    });
  }

  for (const sql of ["SELECT id, report_type AS 计划类型 FROM biz_work_log", "SELECT id, report_type AS `计划类型` FROM biz_work_log", 'SELECT id, report_type AS "计划类型" FROM biz_work_log']) {
    assert.equal(analyzeEditableQueryEditability(sql).editable, true, sql);
  }
});

test("resolves metadata columns with dialect and quote aware identifier rules", () => {
  const postgresColumns = ["id", "ID", "name"];
  assert.equal(resolveMetadataColumnName("postgres", "ID", false, postgresColumns), "id");
  assert.equal(resolveMetadataColumnName("postgres", "ID", true, postgresColumns), "ID");
  assert.equal(resolveMetadataColumnName("postgres", "ID", undefined, postgresColumns), "ID");
  assert.equal(resolveMetadataColumnName("postgres", "Id", true, postgresColumns), undefined);

  assert.equal(resolveMetadataColumnName("kingbase", "ckg023", false, ["CKG023", "CKG096"]), "CKG023");
  assert.equal(resolveMetadataColumnName("kingbase", "ckg023", false, ["CKG023", "Ckg023"]), undefined);
  assert.equal(resolveMetadataColumnName("kingbase", "ckg023", true, ["CKG023"]), undefined);
});

test("requires canonical primary key names instead of case-only matches", () => {
  const lowerId = analyzeEditableQuery("select id, name from case_keys");
  const quotedId = analyzeEditableQuery('select "ID", name from case_keys');

  assert.ok(lowerId);
  assert.ok(quotedId);
  assert.equal(allPrimaryKeysPresent(["ID"], ["id", "name"], lowerId), false);
  assert.equal(allPrimaryKeysPresent(["ID"], ["ID", "name"], quotedId), true);
});

test("rejects ambiguous case-only result column mapping", () => {
  const analysis = analyzeEditableQuery('select id as id, "ID" as "ID" from case_keys');

  assert.ok(analysis);
  assert.equal(sourceColumnsForResult(analysis, ["Id"]), undefined);
});

test("does not bind non-Oracle same-arity label mismatches by projection order", () => {
  const analysis = analyzeEditableQuery("select id, amount as num from users");
  assert.ok(analysis);
  assert.equal(sourceColumnsForResult(analysis, ["id", "amount"]), undefined);
  assert.equal(allEditableColumnsWriteable(analysis, ["id", "amount"]), false);
  assert.equal(sourceColumnsForResult(analysis, ["id", "amount"], undefined, "mysql"), undefined);
  assert.equal(allEditableColumnsWriteable(analysis, ["id", "amount"], undefined, "mysql"), false);
});

test("keeps Oracle queries with a NUM column or alias editable when result labels disagree", () => {
  const byName = analyzeEditableQuery("select id, num from users");
  assert.ok(byName);
  assert.deepEqual(byName.columns, [
    { sourceName: "id", sourceNameQuoted: false, resultName: "id", expression: "id" },
    { sourceName: "num", sourceNameQuoted: false, resultName: "num", expression: "num" },
  ]);
  assert.deepEqual(sourceColumnsForResult(byName, ["ID", "NUM"], undefined, "oracle"), ["id", "num"]);
  assert.equal(allEditableColumnsWriteable(byName, ["ID", "NUM"], undefined, "oracle"), true);
  assert.deepEqual(sourceColumnsForResult(byName, ["ID", "ROWNUM"], undefined, "oracle"), ["id", undefined]);
  assert.equal(sourceColumnsForResult(byName, ["ID", "ROWNUM"], undefined, "oracle")?.[1], undefined);

  const byAlias = analyzeEditableQuery("select id, amount as num from users");
  assert.ok(byAlias);
  assert.deepEqual(sourceColumnsForResult(byAlias, ["ID", "AMOUNT"], undefined, "oracle"), ["id", "amount"]);
  assert.equal(allEditableColumnsWriteable(byAlias, ["ID", "AMOUNT"], undefined, "oracle"), true);
  assert.deepEqual(sourceColumnsForResult(byAlias, ["ID", "NUM", "ROWNUM"], undefined, "oracle"), ["id", "amount", undefined]);
  assert.equal(allEditableColumnsWriteable(byAlias, ["ID", "NUM", "ROWNUM"], undefined, "oracle"), true);
  assert.deepEqual(sourceColumnsForResult(byAlias, ["ID", "AMOUNT", "__dbx_row_num"], undefined, "oracle"), ["id", "amount", undefined]);
  assert.deepEqual(sourceColumnsForResult(byAlias, ["ID", "AMOUNT", "dbx_rn"], undefined, "oracle"), ["id", "amount", undefined]);
  assert.equal(allEditableColumnsWriteable(byAlias, ["ID", "AMOUNT", "__dbx_row_num"], undefined, "oracle"), true);
});

test("tolerates trailing pagination labels for non-Oracle engines", () => {
  const analysis = analyzeEditableQuery("select id, amount as num from users");
  assert.ok(analysis);
  assert.deepEqual(sourceColumnsForResult(analysis, ["id", "num", "__dbx_row_num"], undefined, "mysql"), ["id", "amount", undefined]);
  assert.equal(allEditableColumnsWriteable(analysis, ["id", "num", "__dbx_row_num"], undefined, "mysql"), true);
  assert.deepEqual(sourceColumnsForResult(analysis, ["id", "num", "dbx_rn"], undefined, "mysql"), ["id", "amount", undefined]);
  assert.equal(allEditableColumnsWriteable(analysis, ["id", "num", "dbx_rn"], undefined, "mysql"), true);
  assert.deepEqual(sourceColumnsForResult(analysis, ["id", "num", "ROWNUM"], undefined, "mysql"), ["id", "amount", undefined]);
  assert.equal(allEditableColumnsWriteable(analysis, ["id", "num", "ROWNUM"], undefined, "mysql"), true);
  assert.deepEqual(sourceColumnsForResult(analysis, ["id", "num", "rownum"], undefined, "mysql"), ["id", "amount", undefined]);
});

test("maps ClickHouse simple query results when identifier columns are returned", () => {
  const analysis = analyzeEditableQuery("SELECT id, name, score + 1 AS next_score FROM default.people");

  assert.ok(analysis);
  assert.equal(allPrimaryKeysPresent(["id"], ["id", "name", "next_score"], analysis), true);
  assert.equal(allEditableColumnsWriteable(analysis, ["id", "name", "next_score"]), true);
  assert.deepEqual(sourceColumnsForResult(analysis, ["id", "name", "next_score"]), ["id", "name", undefined]);
});

test("rejects ClickHouse query result editing when identifier source columns are omitted", () => {
  const analysis = analyzeEditableQuery("SELECT name FROM default.people");

  assert.ok(analysis);
  assert.equal(allPrimaryKeysPresent(["id"], ["name"], analysis), false);
  assert.deepEqual(sourceColumnsForResult(analysis, ["name"]), ["name"]);
});

test("recognizes binary type declarations with lengths", () => {
  assert.equal(isBinaryType("binary(16)"), true);
  assert.equal(isBinaryType("VARBINARY(255)"), true);
  assert.equal(isBinaryType("varchar(255)"), false);
});

test("rejects aggregate queries with aggregation reason (#11672)", () => {
  assert.deepEqual(analyzeEditableQueryEditability("SELECT COUNT(*) FROM users"), { editable: false, reason: "aggregation" });
  assert.deepEqual(analyzeEditableQueryEditability("SELECT id, COUNT(0) AS cnt FROM users"), { editable: false, reason: "aggregation" });
  assert.deepEqual(analyzeEditableQueryEditability("SELECT id, SUM(amount) AS total FROM orders GROUP BY id"), { editable: false, reason: "aggregation" });
  assert.deepEqual(
    analyzeEditableQueryEditability(`SELECT 
  R.P_ID, 
  R.SUBJECT, 
  COUNT(0) AS CNT_NUM
  FROM COMMON.RECORD R
 WHERE R.CREATE_TIME >= SYSDATE - INTERVAL '1' DAY
   AND R.SUBJECT = '邮件提醒'
   AND R.P_ID = '123214512'
 GROUP BY R.P_ID, R.SUBJECT`),
    { editable: false, reason: "aggregation" },
  );
});

test("handles comments and escaped quotes without quote desync (#11672)", () => {
  // String literal containing comment markers
  const withCommentInString = analyzeEditableQueryEditability("SELECT id, name FROM users WHERE name = 'hello -- world' AND active = 1");
  assert.equal(withCommentInString.editable, true);

  // Doubled single quote inside string literal
  const withDoubledQuote = analyzeEditableQueryEditability("SELECT id, name FROM users WHERE name = 'don''t stop' GROUP BY id, name");
  assert.deepEqual(withDoubledQuote, { editable: false, reason: "aggregation" });
});

test("keeps scalar-subquery aggregates separate from editable outer rows", () => {
  for (const expression of [
    "(SELECT COUNT(*) FROM orders)",
    "(SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id)",
    "COALESCE((SELECT SUM(amount) FROM orders o WHERE o.user_id = u.id), 0)",
    "((SELECT COUNT(*) FROM orders))",
    "(SELECT COUNT(*) FROM orders UNION SELECT COUNT(*) FROM archived_orders)",
    "(SELECT MAX(amount) FROM orders WHERE amount > (SELECT AVG(amount) FROM orders))",
    "CASE WHEN (SELECT COUNT(*) FROM orders) > 0 THEN 1 ELSE 0 END",
    "(SELECT COUNT(*) FROM orders WHERE note = 'don''t stop')",
  ]) {
    const result = analyzeEditableQueryEditability(`SELECT u.id, u.name, ${expression} AS total FROM users u`);
    assert.equal(result.editable, true, expression);
    if (!result.editable) continue;
    assert.deepEqual(
      result.analysis.columns.map((column) => column.sourceName),
      ["id", "name", undefined],
    );
    assert.equal(result.analysis.tableName, "users");
  }
});

test("rejects outer aggregates inside scalar expressions after nested queries", () => {
  for (const expression of ["COUNT(*)", "COALESCE(SUM(amount), 0)", "ABS(MAX(amount)) + 1", "(SUM(amount))", "COALESCE((SELECT COUNT(*) FROM orders), SUM(amount))", "SUM((SELECT COUNT(*) FROM orders))", "CASE WHEN amount > 0 THEN SUM(amount) ELSE 0 END"]) {
    assert.deepEqual(analyzeEditableQueryEditability(`SELECT ${expression} AS total FROM users`), { editable: false, reason: "aggregation" }, expression);
  }
  assert.deepEqual(analyzeEditableQueryEditability("SELECT name FROM users GROUP BY name"), { editable: false, reason: "aggregation" });
  assert.deepEqual(analyzeEditableQueryEditability("SELECT name FROM users HAVING COUNT(*) > 1"), { editable: false, reason: "aggregation" });
  assert.equal(analyzeEditableQueryEditability("SELECT DISTINCT id, name FROM users").editable, true);
  assert.equal(analyzeEditableQueryEditability("SELECT id, name, 'COUNT(*)' AS note FROM users").editable, true);
  assert.equal(analyzeEditableQueryEditability('SELECT id, "COUNT", name FROM users').editable, true);
});

test("scans grouping keywords with dialect-aware comments and quotes", () => {
  const keywords = ["GROUP", "HAVING"];
  for (const sql of [
    "SELECT name FROM users /* GROUP BY name HAVING COUNT(*) > 1 */",
    "SELECT name FROM users -- GROUP BY name\nWHERE active = 1",
    "SELECT name, 'GROUP BY name HAVING count(*)' AS note FROM users",
    'SELECT "GROUP", "HAVING", name FROM users',
    "SELECT name FROM users WHERE id IN (SELECT id FROM orders GROUP BY id HAVING COUNT(*) > 1)",
  ]) {
    assert.equal(hasTopLevelKeyword(sql, keywords, "oracle"), false, sql);
  }
  assert.equal(hasTopLevelKeyword("SELECT name, q'[don't GROUP BY name]' AS note FROM users", keywords, "oracle"), false);
  assert.equal(hasTopLevelKeyword("SELECT name, $$GROUP BY name HAVING COUNT(*)$$ AS note FROM users", keywords, "postgres"), false);
  assert.equal(hasTopLevelKeyword("SELECT name FROM users # GROUP BY name", keywords, "mysql"), false);
  assert.equal(hasTopLevelKeyword("SELECT `GROUP`, `HAVING` FROM users", keywords, "mysql"), false);
  assert.equal(hasTopLevelKeyword("SELECT [GROUP], [HAVING] FROM users", keywords, "sqlserver"), false);
  assert.equal(hasTopLevelKeyword("SELECT name FROM users WHERE note = 'don\\'t GROUP BY name'", keywords, "mysql"), false);
  assert.equal(hasTopLevelKeyword("SELECT name FROM users WHERE amount = 1--1 GROUP BY name", keywords, "mysql"), true);
  assert.equal(hasTopLevelKeyword("SELECT name FROM users /* ignored */ GROUP BY name", keywords, "oracle"), true);
  assert.equal(hasTopLevelKeyword("SELECT name FROM users HAVING COUNT(*) > 1", keywords, "oracle"), true);
});

test("matches unquoted dialect-folded duplicate labels while keeping quoted labels exact (#16690)", () => {
  const duplicateLower = analyzeEditableQuery("select column1, column1 from table_name");
  assert.ok(duplicateLower);
  for (const dbType of ["oracle", "oceanbase-oracle", "dameng", "db2", "saphana"] as const) {
    assert.equal(allEditableColumnsWriteable(duplicateLower, ["COLUMN1", "COLUMN1"], undefined, dbType), true, dbType);
    assert.deepEqual(sourceColumnsForResult(duplicateLower, ["COLUMN1", "COLUMN1"], undefined, dbType), ["column1", "column1"], dbType);
  }

  const mixedQuoted = analyzeEditableQuery('select column1, "column1" from table_name');
  assert.ok(mixedQuoted);
  assert.equal(mixedQuoted.columns[0]?.resultNameQuoted, undefined);
  assert.equal(mixedQuoted.columns[1]?.resultNameQuoted, true);
  assert.equal(allEditableColumnsWriteable(mixedQuoted, ["COLUMN1", "column1"], undefined, "oracle"), true);
  assert.equal(allEditableColumnsWriteable(mixedQuoted, ["COLUMN1", "COLUMN1"], undefined, "oracle"), false);
  assert.equal(sourceColumnsForResult(mixedQuoted, ["COLUMN1", "COLUMN1"], undefined, "oracle"), undefined);
});
