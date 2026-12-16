import { describe, expect, it, vi } from "vitest";
import { runOracleCompileAction, type OracleCompileQueryRequest, type OracleCompileQueryResult } from "@/lib/database/oracleCompileAction";

/**
 * The Compile action's contract.
 *
 * Two things are load-bearing and cannot be checked from the components (which
 * 5k/7k lines of Vue make untestable): every statement really is built by
 * `oracleCompileSql`, and the verdict comes from `ALL_OBJECTS.STATUS` rather than from
 * the DDL's own (always successful) answer or from counting `ALL_ERRORS` rows.
 */

/** Records every statement the action asked for and answers with the scripted results. */
function fakeRunQuery(results: Array<OracleCompileQueryResult | undefined> = []) {
  const calls: OracleCompileQueryRequest[] = [];
  const runQuery = vi.fn(async (request: OracleCompileQueryRequest) => {
    calls.push(request);
    return results.shift();
  });
  return { runQuery, calls };
}

const baseInput = { connectionId: "c1", database: "ob", databaseType: "oracle", schema: "APP", name: "DO_WORK", objectType: "PROCEDURE" } as const;

const statusSql = (type: string, owner = "APP", name = "DO_WORK") => `SELECT STATUS FROM ALL_OBJECTS WHERE OWNER = '${owner}' AND OBJECT_NAME = '${name}' AND OBJECT_TYPE = '${type}'`;
const errorsSql = (type: string, owner = "APP", name = "DO_WORK") => `SELECT ATTRIBUTE, LINE, POSITION, TEXT FROM ALL_ERRORS WHERE OWNER = '${owner}' AND NAME = '${name}' AND TYPE = '${type}' ORDER BY SEQUENCE`;

describe("runOracleCompileAction", () => {
  it("compiles the object, reads its status back and reports success when it is VALID", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["VALID"]] }]);

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome).toEqual({ status: "success", sql: 'ALTER PROCEDURE "APP"."DO_WORK" COMPILE REUSE SETTINGS;' });
    expect(calls.map((call) => call.stage)).toEqual(["compile", "status"]);
    expect(calls[0]).toMatchObject({ connectionId: "c1", database: "ob", schema: "APP", sql: 'ALTER PROCEDURE "APP"."DO_WORK" COMPILE REUSE SETTINGS;' });
    // The read-back filters by the owner exactly as the tree spells it (no upper-casing)
    // and by OBJECT_TYPE, because a package and its body share a name.
    expect(calls[1].sql).toBe(statusSql("PROCEDURE"));
  });

  it("reports the diagnostics of an INVALID object even though the compile itself answered success", async () => {
    const { runQuery, calls } = fakeRunQuery([
      { rows: [] },
      { rows: [["INVALID"]] },
      {
        rows: [
          ["ERROR", 7, 3, "PL/SQL: Statement ignored"],
          ["ERROR", 9, 1, "PLS-00201: identifier 'X' must be declared"],
        ],
      },
    ]);

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome).toMatchObject({ status: "invalid", message: "LINE 7, COL 3: PL/SQL: Statement ignored\nLINE 9, COL 1: PLS-00201: identifier 'X' must be declared" });
    expect(calls.map((call) => call.stage)).toEqual(["compile", "status", "errors"]);
    expect(calls[2].sql).toBe(errorsSql("PROCEDURE"));
  });

  // A VALID object can still carry WARNING rows; a warning never makes a compile fail.
  it("reports success for a VALID object and never reads its WARNING rows", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["VALID"]] }]);

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome.status).toBe("success");
    expect(calls.map((call) => call.stage)).toEqual(["compile", "status"]);
  });

  // ALL_ERRORS also holds WARNING rows, so even an INVALID object's message body must not
  // present a warning as the reason it failed.
  it("counts only ERROR rows as the failure's diagnostics", async () => {
    const { runQuery } = fakeRunQuery([
      { rows: [] },
      { rows: [["INVALID"]] },
      {
        rows: [
          ["WARNING", 3, 1, "PLW-06002: Unreachable code"],
          ["ERROR", 9, 2, "PLS-00302: component must be declared"],
        ],
      },
    ]);

    expect(await runOracleCompileAction({ ...baseInput, runQuery })).toMatchObject({ status: "invalid", message: "LINE 9, COL 2: PLS-00302: component must be declared" });
  });

  // An object invalidated by a dependency change keeps INVALID with no ALL_ERRORS rows at
  // all; the verdict must still be INVALID.
  it("reports an INVALID object with no stored diagnostics as invalid, with an empty message", async () => {
    const { runQuery } = fakeRunQuery([{ rows: [] }, { rows: [["INVALID"]] }, { rows: [] }]);

    expect(await runOracleCompileAction({ ...baseInput, runQuery })).toMatchObject({ status: "invalid", message: "" });
  });

  it("keeps a mixed-case name and schema quoted as the dictionary spells them, and reads a body as PACKAGE BODY", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["VALID"]] }]);

    await runOracleCompileAction({ ...baseInput, schema: "AppSchema", owner: "AppSchema", name: "doWork", objectType: "package-body", runQuery });

    expect(calls[0].sql).toBe('ALTER PACKAGE "AppSchema"."doWork" COMPILE BODY REUSE SETTINGS;');
    // The dictionary spells the body kind with a space, unlike the tree's package-body.
    expect(calls[1].sql).toBe(statusSql("PACKAGE BODY", "AppSchema", "doWork"));
  });

  it("filters the read-backs by owner, not by the execution schema, when the caller separates them", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["VALID"]] }]);

    await runOracleCompileAction({ ...baseInput, schema: "APP", owner: "PROD_OWNER", runQuery });

    expect(calls[0].sql).toBe('ALTER PROCEDURE "APP"."DO_WORK" COMPILE REUSE SETTINGS;');
    expect(calls[1].sql).toContain("OWNER = 'PROD_OWNER'");
  });

  // `ALTER PACKAGE x COMPILE` recompiles the specification *and* the body, so a spec that
  // compiles while its body does not is still an INVALID object.
  it("reports a package whose body is INVALID as invalid, with the body's diagnostics", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["VALID"]] }, { rows: [["INVALID"]] }, { rows: [["ERROR", 12, 4, 'PLS-00103: Encountered the symbol "END"']] }]);

    const outcome = await runOracleCompileAction({ ...baseInput, name: "PKG", objectType: "PACKAGE", runQuery });

    expect(outcome).toMatchObject({ status: "invalid", message: 'LINE 12, COL 4: PLS-00103: Encountered the symbol "END"' });
    expect(calls[0].sql).toBe('ALTER PACKAGE "APP"."PKG" COMPILE REUSE SETTINGS;');
    expect(calls.map((call) => call.sql)).toEqual([calls[0].sql, statusSql("PACKAGE", "APP", "PKG"), statusSql("PACKAGE BODY", "APP", "PKG"), errorsSql("PACKAGE BODY", "APP", "PKG")]);
  });

  it("reads both units of a type the same way", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["INVALID"]] }, { rows: [["VALID"]] }, { rows: [["ERROR", 2, 1, "PLS-00566"]] }]);

    await runOracleCompileAction({ ...baseInput, name: "T", objectType: "TYPE", runQuery });

    expect(calls[0].sql).toBe('ALTER TYPE "APP"."T" COMPILE REUSE SETTINGS;');
    expect(calls.map((call) => call.sql)).toEqual([calls[0].sql, statusSql("TYPE", "APP", "T"), statusSql("TYPE BODY", "APP", "T"), errorsSql("TYPE", "APP", "T")]);
  });

  it("never runs anything for an object kind Oracle cannot recompile", async () => {
    const { runQuery, calls } = fakeRunQuery();

    expect(await runOracleCompileAction({ ...baseInput, objectType: "sequence", runQuery })).toEqual({ status: "unsupported" });
    expect(await runOracleCompileAction({ ...baseInput, name: "   ", runQuery })).toEqual({ status: "unsupported" });
    expect(calls).toHaveLength(0);
  });

  // The engine gate: OceanBase supports only routines and packages.
  it("never runs anything the engine cannot compile", async () => {
    const { runQuery, calls } = fakeRunQuery();

    expect(await runOracleCompileAction({ ...baseInput, databaseType: "oceanbase-oracle", objectType: "view", runQuery })).toEqual({ status: "unsupported" });
    expect(await runOracleCompileAction({ ...baseInput, databaseType: "oceanbase-oracle", objectType: "type", runQuery })).toEqual({ status: "unsupported" });
    expect(await runOracleCompileAction({ ...baseInput, databaseType: "oceanbase-oracle", objectType: "trigger", runQuery })).toEqual({ status: "unsupported" });
    expect(calls).toHaveLength(0);
  });

  it("compiles an OceanBase trigger only with its verified profile", async () => {
    const { runQuery, calls } = fakeRunQuery([{ rows: [] }, { rows: [["VALID"]] }]);
    const triggerProfile = { contractVersion: 1, identityMode: "exact", engine: "oceanbase-oracle", engineVersion: "4.2.5.7_107" } as const;

    await runOracleCompileAction({ ...baseInput, databaseType: "oceanbase-oracle", objectType: "TRIGGER", name: "TR", options: { triggerProfile }, runQuery });

    expect(calls[0].sql).toBe('ALTER TRIGGER "APP"."TR" COMPILE;');
  });

  it("reports a refused statement as blocked and stops before the read-back", async () => {
    // The production guard resolves undefined; the compile must not be reported as done.
    const { runQuery, calls } = fakeRunQuery([undefined]);

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome).toEqual({ status: "blocked", sql: 'ALTER PROCEDURE "APP"."DO_WORK" COMPILE REUSE SETTINGS;', stage: "compile" });
    expect(calls).toHaveLength(1);
  });

  it("reports a refused status read-back as blocked rather than claiming success", async () => {
    const { runQuery } = fakeRunQuery([{ rows: [] }, undefined]);

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome).toMatchObject({ status: "blocked", stage: "status", sql: statusSql("PROCEDURE") });
  });

  it("reports a compile failure with the exception's own message", async () => {
    const runQuery = vi.fn(async () => {
      throw new Error("ORA-00942: table or view does not exist");
    });

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome).toEqual({ status: "failed", stage: "compile", sql: 'ALTER PROCEDURE "APP"."DO_WORK" COMPILE REUSE SETTINGS;', message: "ORA-00942: table or view does not exist" });
  });

  it("reports a status read-back failure as failed, so the caller shows the dialog instead of a success toast", async () => {
    let call = 0;
    const runQuery = vi.fn(async () => {
      call += 1;
      if (call === 1) return { rows: [] };
      throw new Error("ORA-01031: insufficient privileges");
    });

    const outcome = await runOracleCompileAction({ ...baseInput, runQuery });

    expect(outcome).toMatchObject({ status: "failed", stage: "status", message: "ORA-01031: insufficient privileges" });
  });

  it("reports a diagnostics read-back failure as failed", async () => {
    let call = 0;
    const runQuery = vi.fn(async () => {
      call += 1;
      if (call === 1) return { rows: [] };
      if (call === 2) return { rows: [["INVALID"]] };
      throw new Error("ORA-01031: insufficient privileges");
    });

    expect(await runOracleCompileAction({ ...baseInput, runQuery })).toMatchObject({ status: "failed", stage: "errors", message: "ORA-01031: insufficient privileges" });
  });

  it("falls back to String() for a rejection that is not an Error", async () => {
    const runQuery = vi.fn(async () => {
      throw "agent offline";
    });

    expect(await runOracleCompileAction({ ...baseInput, runQuery })).toMatchObject({ status: "failed", stage: "compile", message: "agent offline" });
  });
});
