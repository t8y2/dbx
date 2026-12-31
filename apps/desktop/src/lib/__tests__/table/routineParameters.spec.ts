import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  getObjectSource: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => apiMocks);

import { oraclePackageMemberEntries } from "@/lib/sql/oraclePackageMembers";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { buildProcedureExecutionSqlFromValues } from "@/lib/table/routineExecutionSql";
import { loadOraclePackageProcedureParameters, loadRoutineParameters, routineParametersQuery, supportsRoutineParameterMetadata } from "@/lib/table/routineParameters";
import type { QueryResult } from "@/types/database";

function queryResult(columns: string[], rows: unknown[][]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 0 };
}

const ORACLE_STANDALONE_SQL = `SELECT
  ARGUMENT_NAME AS "name",
  DATA_TYPE AS "data_type",
  IN_OUT AS "mode",
  POSITION AS "ordinal",
  DEFAULTED AS "has_default"
FROM ALL_ARGUMENTS
WHERE OWNER = UPPER('DBX_DEBUG')
  AND OBJECT_NAME = UPPER('DBX_PROBE')
  AND POSITION > 0
ORDER BY SEQUENCE;`;

describe("Oracle routine parameter SQL", () => {
  it("keeps the standalone Oracle shape unchanged (no PROCEDURE_NAME, no join)", () => {
    expect(
      routineParametersQuery({
        databaseType: "oracle",
        schema: "DBX_DEBUG",
        routineName: "DBX_PROBE",
      }),
    ).toBe(ORACLE_STANDALONE_SQL);
  });
});

describe("GaussDB routine parameter metadata", () => {
  const columns = ["name", "data_type", "mode", "ordinal", "has_default", "signature_count"];

  beforeEach(() => {
    apiMocks.executeQuery.mockReset();
  });

  it.each(["gaussdb", "opengauss"] as const)("recognizes %s as supporting routine parameters", (databaseType) => {
    expect(supportsRoutineParameterMetadata(databaseType)).toBe(true);
  });

  it("uses a GaussDB-compatible query without LATERAL, FILTER or prodefaultargpos", () => {
    const gaussdbSql = routineParametersQuery({ databaseType: "gaussdb", schema: "db_jxh_cust", routineName: "p_event_data_archive" });
    expect(gaussdbSql).toContain("WITH routines AS");
    expect(gaussdbSql).toContain("pg_catalog.row_to_json(p)->>'prokind' = 'p'");
    expect(gaussdbSql).toContain("pg_catalog.generate_series(1, greatest(arg_count, 1))");
    expect(gaussdbSql).toContain("SUM(CASE WHEN COALESCE(g.proargmodes[g.ordinal], 'i') IN ('i', 'b', 'v') THEN 1 ELSE 0 END) OVER (ORDER BY g.ordinal)");
    expect(gaussdbSql).not.toMatch(/\bLATERAL\b/i);
    expect(gaussdbSql).not.toMatch(/\bFILTER\s*\(/i);
    expect(gaussdbSql).not.toContain("prodefaultargpos");
    expect(gaussdbSql).toContain("n.nspname = E'db_jxh_cust'");
    expect(gaussdbSql).toContain("p.proname = E'p_event_data_archive'");
  });

  it.each(["gaussdb", "opengauss"] as const)("loads the selected %s overload with unnamed array and OUT parameters", async (databaseType) => {
    apiMocks.executeQuery.mockResolvedValueOnce(
      queryResult(columns, [
        [null, "integer[]", "IN", 1, false, 1],
        [null, "integer", "OUT", 2, false, 1],
      ]),
    );

    const parameters = await loadRoutineParameters({
      connectionId: "gauss",
      database: "app",
      databaseType,
      schema: "dbx_review",
      routineName: "review_overload",
      routineSignature: "integer[], OUT integer",
    });
    const query = apiMocks.executeQuery.mock.calls[0][2] as string;
    expect(query).toContain("pg_catalog.pg_get_function_identity_arguments(p.oid) = E'integer[], OUT integer'");
    expect(apiMocks.executeQuery).toHaveBeenCalledWith("gauss", "app", query, "dbx_review", undefined, { maxRows: 1024, pageSize: 1024 });
    expect(parameters.map(({ name, mode, dataType, isUnnamed }) => [name, mode, dataType, isUnnamed])).toEqual([
      ["arg1", "IN", "integer[]", true],
      ["arg2", "OUT", "integer", true],
    ]);

    const input = { ...parameters[0], value: "{17,29}" };
    const output = { ...parameters[1], value: "ignored" };
    const callSql = (value = input) => buildProcedureExecutionSqlFromValues({ databaseType, schema: "dbx_review", routineName: "review_overload", parameters: [value, output] });
    expect(callSql()).toBe(`CALL "dbx_review"."review_overload"(CAST(E'{17,29}' AS integer[]), NULL);`);
    expect(callSql({ ...input, useNull: true })).toBe(`CALL "dbx_review"."review_overload"(CAST(NULL AS integer[]), NULL);`);
  });

  it("keeps named GaussDB parameters and maps defaults", async () => {
    apiMocks.executeQuery.mockResolvedValueOnce(
      queryResult(columns, [
        ["in_date", "integer", "IN", 1, false, 1],
        ["in_param", "character varying", "IN", 2, false, 1],
        ["code", "character varying", "OUT", 3, false, 1],
        ["msg", "character varying", "OUT", 4, false, 1],
      ]),
    );
    const parameters = await loadRoutineParameters({
      connectionId: "connection-1",
      database: "dbx_test",
      databaseType: "gaussdb",
      schema: "public",
      routineName: "p_event_data_archive",
    });
    expect(parameters).toEqual([
      { name: "in_date", dataType: "integer", mode: "IN", ordinal: 1, hasDefault: false },
      { name: "in_param", dataType: "character varying", mode: "IN", ordinal: 2, hasDefault: false },
      { name: "code", dataType: "character varying", mode: "OUT", ordinal: 3, hasDefault: false },
      { name: "msg", dataType: "character varying", mode: "OUT", ordinal: 4, hasDefault: false },
    ]);
    expect(apiMocks.executeQuery.mock.calls[0][2]).not.toContain("pg_get_function_identity_arguments(p.oid) =");
    expect(
      buildProcedureExecutionSqlFromValues({
        databaseType: "gaussdb",
        schema: "public",
        routineName: "p_event_data_archive",
        parameters: parameters.map((parameter) => ({
          ...parameter,
          value: parameter.name === "in_date" ? "17" : parameter.name === "in_param" ? "o'clock" : "",
        })),
      }),
    ).toBe(`CALL "public"."p_event_data_archive"(CAST(E'17' AS integer), CAST(E'o''clock' AS character varying), NULL, NULL);`);
  });

  it("omits trailing defaults only when later GaussDB arguments have real names", () => {
    const base = { databaseType: "gaussdb" as const, schema: "dbx_review", routineName: "review_overload" };
    const positional = { name: "arg1", dataType: "integer", mode: "IN" as const, ordinal: 1, isUnnamed: true, value: "17" };
    const defaulted = { name: "offset", dataType: "integer", mode: "IN" as const, ordinal: 2, hasDefault: true, useDefault: true, value: "" };
    const namedOutput = { name: "total", dataType: "integer", mode: "OUT" as const, ordinal: 3, value: "" };
    const unnamedOutput = { ...namedOutput, name: "arg3", isUnnamed: true };
    expect(buildProcedureExecutionSqlFromValues({ ...base, parameters: [positional, defaulted, namedOutput] })).toBe(`CALL "dbx_review"."review_overload"(CAST(E'17' AS integer), "total" => NULL);`);
    expect(buildProcedureExecutionSqlFromValues({ ...base, parameters: [positional, defaulted, unnamedOutput] })).toBe("");
  });

  it("selects a zero-argument GaussDB procedure without falling back to another overload", async () => {
    apiMocks.executeQuery.mockResolvedValueOnce(queryResult(columns, [[null, null, "IN", 1, false, 1]]));
    const options = { connectionId: "gauss", database: "app", databaseType: "gaussdb" as const, schema: "dbx_review", routineName: "no_args" };
    await expect(loadRoutineParameters({ ...options, routineSignature: "" })).resolves.toEqual([]);
    expect(apiMocks.executeQuery.mock.calls[0][2]).toContain("length(pg_catalog.pg_get_function_identity_arguments(p.oid)) = 0");

    apiMocks.executeQuery.mockResolvedValueOnce(queryResult(columns, [[null, "integer", "IN", 1, false, 2]]));
    await expect(loadRoutineParameters(options)).rejects.toThrow("Could not identify the selected procedure signature");
  });

  it("matches the legacy GaussDB signature when the identity formatter is unavailable", async () => {
    apiMocks.executeQuery.mockRejectedValueOnce(new Error("function pg_catalog.pg_get_function_identity_arguments(oid) does not exist")).mockResolvedValueOnce(queryResult(columns, [["items", "text[]", "IN", 1, false, 1]]));
    const options = {
      connectionId: "gauss",
      database: "app",
      databaseType: "gaussdb" as const,
      schema: "dbx_review",
      routineName: "review_overload",
      routineSignature: "items text[]",
    };
    await expect(loadRoutineParameters(options)).resolves.toMatchObject([{ name: "items", dataType: "text[]", mode: "IN" }]);
    expect(apiMocks.executeQuery.mock.calls[1][2]).toContain("pg_catalog.pg_get_function_arguments(p.oid) = E'items text[]'");
  });

  it("surfaces GaussDB parameter query errors instead of treating them as an empty signature", async () => {
    apiMocks.executeQuery.mockResolvedValueOnce({
      ...queryResult(columns, [['column "prodefaultargpos" does not exist']]),
      execution_error: true,
      error: { code: "42601", detail: 'column "prodefaultargpos" does not exist' } as never,
    });
    await expect(
      loadRoutineParameters({
        connectionId: "gauss",
        database: "app",
        databaseType: "gaussdb",
        schema: "public",
        routineName: "p_event_data_archive",
      }),
    ).rejects.toThrow('column "prodefaultargpos" does not exist');
  });
});

describe("OceanBase-Oracle routine parameter SQL", () => {
  it("keeps the standalone shape for OceanBase-Oracle", () => {
    expect(
      routineParametersQuery({
        databaseType: "oceanbase-oracle",
        schema: "DBX_DEBUG",
        routineName: "DBX_PROBE",
      }),
    ).toBe(ORACLE_STANDALONE_SQL);
  });
});

describe("Oracle standalone routine loading", () => {
  beforeEach(() => {
    apiMocks.executeQuery.mockReset();
    apiMocks.getObjectSource.mockReset();
  });

  it("retries without DEFAULTED only when the Oracle dictionary lacks that column", async () => {
    apiMocks.executeQuery.mockRejectedValueOnce(new Error('ORA-00904: "DEFAULTED": invalid identifier')).mockResolvedValueOnce(queryResult(["name", "data_type", "mode", "ordinal", "has_default"], [["P", "NUMBER", "IN", 1, null]]));
    const options = { connectionId: "conn", database: "db", databaseType: "oracle" as const, schema: "DBX_DEBUG", routineName: "DBX_PROBE" };
    await expect(loadRoutineParameters(options)).resolves.toEqual([{ name: "P", dataType: "NUMBER", mode: "IN", ordinal: 1, hasDefault: false }]);
    expect(apiMocks.executeQuery.mock.calls.map((call) => call[2])).toEqual([ORACLE_STANDALONE_SQL, ORACLE_STANDALONE_SQL.replace("DEFAULTED", "NULL")]);
  });

  it.each(["oracle", "dameng", "oceanbase-oracle"] as const)("preserves unrelated dictionary errors on %s", async (databaseType) => {
    const error = new Error(databaseType === "oracle" ? 'ORA-00904: "DEFAULTED_FLAG": invalid identifier' : 'ORA-00904: "DEFAULTED": invalid identifier');
    apiMocks.executeQuery.mockRejectedValue(error);
    await expect(loadRoutineParameters({ connectionId: "conn", database: "db", databaseType, schema: "APP", routineName: "P" })).rejects.toBe(error);
    expect(apiMocks.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("loads standalone metadata and maps parameter modes, ordinals and defaults", async () => {
    apiMocks.executeQuery.mockResolvedValue(
      queryResult(
        ["name", "data_type", "mode", "ordinal", "has_default"],
        [
          ["INPUT_COUNT", "BINARY_INTEGER", "IN", "1", "N"],
          ["LABEL", "VARCHAR2", "IN", "2", "Y"],
          ["TOTAL", "BINARY_INTEGER", "IN/OUT", "3", "N"],
          ["DETAIL", "VARCHAR2", "OUT", "4", "N"],
        ],
      ),
    );

    await expect(
      loadRoutineParameters({
        connectionId: "connection-1",
        database: "dbatest",
        databaseType: "oracle",
        schema: "DBX_DEBUG",
        routineName: "DBX_PROBE",
      }),
    ).resolves.toEqual([
      { name: "INPUT_COUNT", dataType: "BINARY_INTEGER", mode: "IN", ordinal: 1, hasDefault: false },
      { name: "LABEL", dataType: "VARCHAR2", mode: "IN", ordinal: 2, hasDefault: true },
      { name: "TOTAL", dataType: "BINARY_INTEGER", mode: "INOUT", ordinal: 3, hasDefault: false },
      { name: "DETAIL", dataType: "VARCHAR2", mode: "OUT", ordinal: 4, hasDefault: false },
    ]);

    expect(apiMocks.executeQuery).toHaveBeenCalledWith("connection-1", "dbatest", ORACLE_STANDALONE_SQL, "DBX_DEBUG", undefined, {
      maxRows: 200,
      pageSize: 200,
    });
  });
});

describe("Oracle package procedure execution", () => {
  const spec = `CREATE PACKAGE "Owner"."Pkg" AS
    PROCEDURE no_args;
    PROCEDURE "Run.It"("inValue" NUMBER DEFAULT 42, "outValue" OUT VARCHAR2);
  END;`;
  const body = `CREATE PACKAGE BODY "Owner"."Pkg" AS
    PROCEDURE "Run.It"("inValue" NUMBER, "outValue" OUT VARCHAR2) IS BEGIN NULL; END;
    PROCEDURE "Run.It"("inValue" VARCHAR2, "outValue" OUT VARCHAR2) IS BEGIN NULL; END;
  END;`;
  const [publicMember, privateOverload] = oraclePackageMemberEntries(body);
  const target = { connectionId: "connection-1", database: "dbatest", schema: "Owner", packageName: "Pkg", member: publicMember! };
  const columns = ["name", "data_type", "mode", "ordinal", "has_default", "signature_count"];

  beforeEach(() => {
    apiMocks.getObjectSource.mockReset().mockResolvedValue({ source: spec });
    apiMocks.executeQuery.mockReset();
  });

  it("preserves the overload guard when a legacy Oracle package lacks DEFAULTED", async () => {
    apiMocks.executeQuery.mockRejectedValueOnce('ORA-00904: "A"."DEFAULTED": invalid identifier').mockResolvedValueOnce(queryResult(columns, [["inValue", "NUMBER", "IN", 1, null, 2]]));
    await expect(loadOraclePackageProcedureParameters(target)).resolves.toEqual({ unavailable: "overloaded" });
    expect(apiMocks.executeQuery.mock.calls[1]?.[2]).toBe(apiMocks.executeQuery.mock.calls[0]?.[2].replace("a.DEFAULTED", "NULL"));
  });

  it("loads the exact public member and generates a three-part call with defaults and output", async () => {
    apiMocks.executeQuery.mockResolvedValue(
      queryResult(columns, [
        ["inValue", "NUMBER", "IN", 1, "Y", 1],
        ["outValue", "VARCHAR2", "OUT", 2, "N", 1],
      ]),
    );
    const result = await loadOraclePackageProcedureParameters(target);
    expect(apiMocks.getObjectSource).toHaveBeenCalledWith("connection-1", "dbatest", "Owner", "Pkg", "PACKAGE");
    expect(apiMocks.executeQuery.mock.calls[0]?.[2]).toContain("p.PROCEDURE_NAME = 'Run.It'");
    expect(result).toHaveProperty("parameters");
    if (!("parameters" in result)) throw new Error("Expected public procedure parameters");
    const sql = buildProcedureExecutionSqlFromValues({
      databaseType: "oracle",
      schema: target.schema,
      packageName: target.packageName,
      routineName: target.member.databaseName,
      parameters: result.parameters.map((parameter) => ({ ...parameter, value: "", useDefault: parameter.hasDefault })),
    });
    expect(sql).toContain('"Owner"."Pkg"."Run.It"("outValue" => dbx_output_2);');
    expect(sql).toContain("DBMS_OUTPUT.PUT_LINE('outValue = '");
  });

  it.each([null, 0])("keeps no-argument procedures with dictionary position %s", async (position) => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, [[null, null, null, position, null, 1]]));
    await expect(loadOraclePackageProcedureParameters({ ...target, member: oraclePackageMemberEntries(spec)[0]! })).resolves.toEqual({ parameters: [] });
  });

  it("does not treat a private body overload as the public procedure with the same name", async () => {
    await expect(loadOraclePackageProcedureParameters({ ...target, member: privateOverload! })).resolves.toEqual({ unavailable: "notCallable" });
    expect(apiMocks.executeQuery).not.toHaveBeenCalled();
  });

  it("blocks ambiguous overloads even if the response contains rows for only the first signature", async () => {
    apiMocks.executeQuery.mockResolvedValue(
      queryResult(columns, [
        ["inValue", "NUMBER", "IN", 1, "Y", "2"],
        ["outValue", "VARCHAR2", "OUT", 2, "N", "2"],
      ]),
    );
    await expect(loadOraclePackageProcedureParameters(target)).resolves.toEqual({ unavailable: "overloaded" });
  });

  it("blocks a partial protocol result for a procedure with parameters", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, [["inValue", "NUMBER", "IN", 1, "Y", 1]]));
    await expect(loadOraclePackageProcedureParameters(target)).resolves.toEqual({ unavailable: "notCallable" });
  });
});

describe("达梦过程参数", () => {
  const target = { databaseType: "dameng", connectionId: "dm", database: "demo", schema: "APP", routineName: "FIND_VALUE" } as const;
  const columns = ["name", "data_type", "mode", "ordinal", "has_default"];

  beforeEach(() => {
    apiMocks.executeQuery.mockReset();
    apiMocks.getObjectSource.mockReset();
  });

  it("字典为空时从声明读取参数，忽略示例调用和正文", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({
      source: `CREATE OR REPLACE PROCEDURE "APP"."FIND_VALUE"(
        -- CALL FIND_VALUE('demo');
        search_string VARCHAR2, -- 查询内容
        p_limit IN NUMBER(9, 2) DEFAULT 1.5,
        p_result OUT VARCHAR2
      ) AS BEGIN NULL; END;`,
    });

    const parameters = await loadRoutineParameters(target);
    expect(apiMocks.getObjectSource).toHaveBeenCalledWith("dm", "demo", "APP", "FIND_VALUE", "PROCEDURE");
    expect(parameters).toMatchObject([
      { name: "SEARCH_STRING", mode: "IN", ordinal: 1, dataType: "VARCHAR2" },
      { name: "P_LIMIT", mode: "IN", ordinal: 2, dataType: "NUMBER(9, 2)", hasDefault: true, defaultValue: "1.5" },
      { name: "P_RESULT", mode: "OUT", ordinal: 3, dataType: "VARCHAR2" },
    ]);
    const sql = buildProcedureExecutionSqlFromValues({ ...target, parameters: parameters.map((parameter) => ({ ...parameter, value: "demo", useDefault: !!parameter.hasDefault })) });
    expect(sql).toContain(`"APP"."FIND_VALUE"("SEARCH_STRING" => 'demo', "P_RESULT" => dbx_output_3)`);
    expect(sql).toContain('SELECT dbx_output_3 AS "P_RESULT" FROM DUAL;');
  });

  it.each(["IF NOT EXISTS APP.FIND_VALUE", '"APP"."FIND_VALUE" WITH ENCRYPTION', "IF NOT EXISTS APP.FIND_VALUE WITH ENCRYPTION", "FIND_VALUE"])("识别达梦过程声明 %s 和OUT IN参数", async (header) => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({ source: `CREATE PROCEDURE ${header}(price OUT IN DEC(9, 2), note OUT VARCHAR2) AS BEGIN NULL; END;` });
    const parameters = await loadRoutineParameters(target);
    expect(parameters).toMatchObject([
      { name: "PRICE", mode: "INOUT", dataType: "DEC(9, 2)", ordinal: 1 },
      { name: "NOTE", mode: "OUT", dataType: "VARCHAR2", ordinal: 2 },
    ]);
  });

  it("跳过中间默认参数时按达梦规则折叠普通名称，保留显式引用的大小写和双引号", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({ source: 'PROCEDURE FIND_VALUE(p_step INT, p_delta INT DEFAULT 3, "pTotal" IN OUT DEC(9, 2), "p""Text" OUT VARCHAR2) AS BEGIN NULL; END;' });
    const parameters = await loadRoutineParameters(target);
    const sql = buildProcedureExecutionSqlFromValues({ ...target, parameters: parameters.map((parameter, index) => ({ ...parameter, value: ["5", "", "7.25", ""][index], useDefault: parameter.hasDefault })) });
    expect(sql).toContain('"APP"."FIND_VALUE"("P_STEP" => 5, "pTotal" => dbx_output_3, "p""Text" => dbx_output_4);');
    expect(sql).toContain('SELECT dbx_output_3 AS "pTotal", dbx_output_4 AS "p""Text" FROM DUAL;');
  });

  it("优先按顺序使用通用JDBC的结构化元数据，排除返回值", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({
      source: "",
      routine_parameters: [
        { mode: "OUT", name: "RESULT", type_name: "INTEGER", ordinal: 2 },
        { mode: "RETURN", type_name: "INTEGER", ordinal: 0 },
        { mode: "IN", name: "WORD", type_name: "VARCHAR", jdbc_type: 12, length: 100, ordinal: 1 },
      ],
    });
    await expect(loadRoutineParameters(target)).resolves.toMatchObject([
      { name: "WORD", mode: "IN", dataType: "VARCHAR(100)", ordinal: 1 },
      { name: "RESULT", mode: "OUT", dataType: "INTEGER", ordinal: 2 },
    ]);
  });

  it("空JDBC参数列表不能掩盖缺失的声明或声明中的参数", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValueOnce({ source: "", routine_parameters: [] });
    await expect(loadRoutineParameters(target)).rejects.toThrow(SyntaxError);
    apiMocks.getObjectSource.mockResolvedValueOnce({ source: "PROCEDURE FIND_VALUE(p_label VARCHAR(40) DEFAULT q'[it's // (a,b)]') AS BEGIN NULL; END;", routine_parameters: [] });
    await expect(loadRoutineParameters(target)).resolves.toMatchObject([{ name: "P_LABEL", defaultValue: "q'[it's // (a,b)]'" }]);
  });

  it("字典为空且读取声明失败时保留错误，避免误判为无参过程", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockRejectedValue(new Error("source unavailable"));
    await expect(loadRoutineParameters(target)).rejects.toThrow("source unavailable");
  });

  it("字典已返回参数时不加载源码", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, [["P_ID", "INTEGER", "IN", 1, "N"]]));
    await expect(loadRoutineParameters(target)).resolves.toMatchObject([{ name: "P_ID", dataType: "INTEGER" }]);
    expect(apiMocks.getObjectSource).not.toHaveBeenCalled();
  });

  it("达梦优先使用明确的精度，保留零标度、字符长度单位和时间精度", async () => {
    apiMocks.executeQuery.mockResolvedValue(
      queryResult(
        [...columns, "data_length", "data_precision", "data_scale"],
        [
          ["P_RATE", "NUMERIC", "IN/OUT", 1, "N", 16, "9", "2"],
          ["P_ZERO", "NUMBER", "OUT", 2, "N", 5, null, 0],
          ["P_TEXT", "VARCHAR", "OUT", 3, "N", 7, null, 7],
          ["P_TIME", "TIMESTAMP", "OUT", 4, "N", 8, null, 3],
        ],
      ),
    );
    const parameters = await loadRoutineParameters(target);
    expect(parameters.map((parameter) => parameter.dataType)).toEqual(["NUMERIC(9,2)", "NUMBER(5,0)", "VARCHAR(7 CHAR)", "TIMESTAMP(3)"]);
  });

  it.each([
    [null, null, 2],
    [0, null, 0],
    [39, null, 2],
    [9, 39, 2],
    [9, null, null],
    [9, null, ""],
    [9, null, 10],
    [9, null, "2); DELETE FROM T; --"],
  ])("达梦定点出参尺寸不可信时阻止调用，长度%s，精度%s，标度%s", async (length, precision, scale) => {
    apiMocks.executeQuery.mockResolvedValue(queryResult([...columns, "data_length", "data_precision", "data_scale"], [["P_TOTAL", "DECIMAL", "IN/OUT", 1, "N", length, precision, scale]]));
    await expect(loadRoutineParameters(target)).rejects.toThrow(SyntaxError);
  });

  it("达梦DM8集成用例从声明和非空字典生成相同的定点参数调用块", async () => {
    const fixture = readFileSync(new URL("../../../../../../agents/drivers/dameng/src/test/resources/routine-call.sql", import.meta.url), "utf8");
    const [source, call] = fixture.trim().split(/\r?\n\/\r?\n/);
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({ source });
    const options = { ...target, routineName: "DBX_DM_12147" };
    const parameters = await loadRoutineParameters(options);
    expect(parameters.map(({ name, mode }) => [name, mode])).toEqual([
      ["P_STEP", "IN"],
      ["P_TOTAL", "INOUT"],
      ["P_TEXT", "OUT"],
      ["P_INPUT", "OUT"],
    ]);
    const build = (params: typeof parameters) => buildProcedureExecutionSqlFromValues({ databaseType: options.databaseType, routineName: options.routineName, parameters: params.map((parameter, index) => ({ ...parameter, value: ["5", "7.25", "", ""][index] })) });
    expect(build(parameters)).toBe(call);
    apiMocks.getObjectSource.mockClear();
    apiMocks.executeQuery.mockResolvedValue(
      queryResult(
        [...columns, "data_length", "data_precision", "data_scale"],
        [
          ["P_STEP", "INT", "IN", 1, "N", 4, null, 0],
          ["P_TOTAL", "DECIMAL", "IN/OUT", 2, "N", 9, null, 2],
          ["P_TEXT", "VARCHAR", "OUT", 3, "N", 100, null, 0],
          ["P_INPUT", "DECIMAL", "OUT", 4, "N", 9, null, 2],
        ],
      ),
    );
    const sql = build(await loadRoutineParameters(options));
    const query = apiMocks.executeQuery.mock.calls[1][2];
    expect(query).toContain('SEQUENCE AS "ordinal"');
    expect(query).toContain('DATA_LENGTH AS "data_length"');
    expect(query).toContain('DATA_PRECISION AS "data_precision"');
    expect(query).toContain('DATA_SCALE AS "data_scale"');
    expect(query).toContain("POSITION >= 0");
    expect(apiMocks.getObjectSource).not.toHaveBeenCalled();
    expect(sql).toBe(call);
    expect(splitSqlStatementRanges(sql, "dameng").map((range) => range.sql)).toEqual([sql]);
  });

  it("只读取声明头，跳过双斜线注释并保留字符串中的斜线", async () => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({
      source: `// PROCEDURE bad(a INTEGER)
        CREATE PROCEDURE FIND_VALUE(p_url VARCHAR(30) DEFAULT 'https://dbx', // , )
          p_count IN // 方向
          OUT DEC(9, // 精度
          2)) AUTHID CURRENT_USER IS BEGIN PRINT q'[it's (a,b)]'; END;`,
    });
    await expect(loadRoutineParameters(target)).resolves.toMatchObject([
      { name: "P_URL", defaultValue: "'https://dbx'" },
      { name: "P_COUNT", mode: "INOUT", dataType: "DEC(9, 2)" },
    ]);
  });

  it.each(["PROCEDURE FIND_VALUE AS BEGIN helper(42); END;", "PROCEDURE FIND_VALUE() AUTHID DEFINER IS BEGIN PRINT q'[it's ok]'; END;"])("确认无参后才允许空参数 %s", async (source) => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({ source });
    await expect(loadRoutineParameters(target)).resolves.toEqual([]);
  });

  it.each([
    "",
    "FUNCTION FIND_VALUE(p INTEGER) RETURN INT AS BEGIN RETURN p; END;",
    "PROCEDURE FIND_VALUE(p INTEGER, broken) AS BEGIN NULL; END;",
    "PROCEDURE FIND_VALUE(p INTEGER, ) AS BEGIN NULL; END;",
    "PROCEDURE FIND_VALUE(p INTEGER AS BEGIN NULL; END;",
    "PROCEDURE FIND_VALUE(p IN INT DEFAULT ) AS BEGIN NULL; END;",
    "PROCEDURE FIND_VALUE(p IN ???) AS BEGIN NULL; END;",
    "PROCEDURE FIND_VALUE",
    "PROCEDURE FIND_VALUE WITH ENCRYPTION ***",
    "PROCEDURE FIND_VALUE(p INT) /*",
  ])("无法确认过程声明时报告失败 %s", async (source) => {
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    apiMocks.getObjectSource.mockResolvedValue({ source });
    await expect(loadRoutineParameters(target)).rejects.toThrow();
  });

  it("不把字典返回的错误行当作参数", async () => {
    apiMocks.executeQuery.mockResolvedValue({ ...queryResult(columns, [["read denied"]]), execution_error: true, error: { detail: "read denied" } });
    await expect(loadRoutineParameters(target)).rejects.toThrow("read denied");
    expect(apiMocks.getObjectSource).not.toHaveBeenCalled();
  });

  it("字典查询失败时保留原始错误", async () => {
    apiMocks.executeQuery.mockRejectedValue(new Error("read denied"));
    await expect(loadRoutineParameters(target)).rejects.toThrow("read denied");
    expect(apiMocks.getObjectSource).not.toHaveBeenCalled();
  });
});
