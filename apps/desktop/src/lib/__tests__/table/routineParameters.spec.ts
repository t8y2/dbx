import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  getObjectSource: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => apiMocks);

import { oraclePackageMemberEntries } from "@/lib/sql/oraclePackageMembers";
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

describe("PostgreSQL compatible procedure metadata", () => {
  const target = { connectionId: "td", databaseType: "postgres" as const, database: "app", schema: "CMSCONFIG", routineName: "P_EMP02090" };
  const columns = ["name", "data_type", "mode", "ordinal", "has_default", "signature_count"];

  beforeEach(() => {
    apiMocks.executeQuery.mockReset();
  });

  it("reads only the selected procedure using the procedure flags supported by the object browser", async () => {
    const routineSignature = 'IN "I_BUSI_DATE" character, OUT "O_RETURN_MSG" character varying, OUT "O_RETURN_CODE" integer';
    apiMocks.executeQuery.mockResolvedValueOnce(
      queryResult(columns, [
        ["I_BUSI_DATE", "character", "IN", 1, false, 1],
        ["O_RETURN_MSG", "character varying", "OUT", 2, false, 1],
        ["O_RETURN_CODE", "integer", "OUT", 3, false, 1],
      ]),
    );
    const args = await loadRoutineParameters({ ...target, routineSignature });
    const sql = apiMocks.executeQuery.mock.calls[0][2];
    expect(sql).toContain("pg_catalog.row_to_json(p)->>'prokind' = 'p'");
    expect(sql).toContain("pg_catalog.row_to_json(p)->>'prosp' = 'true'");
    expect(sql).not.toContain("p.prokind");
    expect(sql).toContain(`pg_catalog.pg_get_function_identity_arguments(p.oid) = E'${routineSignature}'`);
    expect(args.map(({ name, mode }) => [name, mode])).toEqual([
      ["I_BUSI_DATE", "IN"],
      ["O_RETURN_MSG", "OUT"],
      ["O_RETURN_CODE", "OUT"],
    ]);
    const call = buildProcedureExecutionSqlFromValues({ ...target, parameters: args.map((p) => ({ ...p, value: p.mode === "IN" ? "20261231" : "ignored" })) });
    expect(call).toBe(`CALL "CMSCONFIG"."P_EMP02090"(CAST(E'20261231' AS pg_catalog.bpchar), NULL, NULL);`);
  });

  it("accepts a full legacy signature with defaults and escapes its literal", async () => {
    const routineSignature = "IN arg text DEFAULT 'x\\y'::text";
    const sql = routineParametersQuery({ ...target, routineSignature });
    expect(sql).toContain("pg_catalog.pg_get_function_arguments(p.oid) = E'IN arg text DEFAULT ''x\\\\y''::text'");
    apiMocks.executeQuery.mockRejectedValueOnce(new Error("函数 pg_catalog.pg_get_function_identity_arguments(oid) 不存在 (SQLSTATE 42883)")).mockResolvedValueOnce(queryResult(columns, [["arg", "text", "IN", 1, true, 1]]));
    await expect(loadRoutineParameters({ ...target, routineSignature })).resolves.toMatchObject([{ name: "arg", hasDefault: true }]);
    expect(apiMocks.executeQuery.mock.calls[1][2]).not.toContain("pg_get_function_identity_arguments");
  });

  it.each(["permission denied for function pg_get_function_identity_arguments", "function row_to_json does not exist"])("doesn't fall back for %s", async (message) => {
    apiMocks.executeQuery.mockRejectedValueOnce(new Error(message));
    await expect(loadRoutineParameters({ ...target, routineSignature: "IN id integer" })).rejects.toThrow(message);
    expect(apiMocks.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("keeps bit width and quoted text intact, and refuses to invent a name after an omitted default", () => {
    const values = [
      { name: "payload", dataType: "bit", mode: "IN" as const, ordinal: 1, value: "101001" },
      { name: "note", dataType: "character varying", mode: "INOUT" as const, ordinal: 2, value: "Jim's" },
      { name: "code", dataType: "integer", mode: "OUT" as const, ordinal: 3, value: "ignored" },
    ];
    expect(buildProcedureExecutionSqlFromValues({ ...target, parameters: values })).toBe(`CALL "CMSCONFIG"."P_EMP02090"(CAST(E'101001' AS pg_catalog.bit), CAST(E'Jim''s' AS character varying), NULL);`);
    expect(
      buildProcedureExecutionSqlFromValues({
        ...target,
        parameters: [
          { ...values[0], useDefault: true, hasDefault: true },
          { ...values[2], isUnnamed: true },
        ],
      }),
    ).toBe("");
  });

  it("distinguishes an explicit empty signature from absent or stale signatures", async () => {
    apiMocks.executeQuery.mockResolvedValueOnce(queryResult(columns, [[null, null, "IN", 1, false, 1]]));
    await expect(loadRoutineParameters({ ...target, routineSignature: "" })).resolves.toEqual([]);
    expect(apiMocks.executeQuery.mock.calls[0][2]).toContain("length(pg_catalog.pg_get_function_identity_arguments(p.oid)) = 0");
    apiMocks.executeQuery.mockResolvedValueOnce(queryResult(columns, [["x", "integer", "IN", 1, false, 2]]));
    await expect(loadRoutineParameters(target)).rejects.toThrow("selected procedure signature");
    apiMocks.executeQuery.mockResolvedValue(queryResult(columns, []));
    await expect(loadRoutineParameters({ ...target, routineSignature: "IN old integer" })).rejects.toThrow("selected procedure signature");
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

describe("OceanBase-Oracle and Dameng routine parameter SQL (unchanged)", () => {
  it.each(["oceanbase-oracle", "dameng"] as const)("keeps the standalone shape for %s", (databaseType) => {
    expect(
      routineParametersQuery({
        databaseType,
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
