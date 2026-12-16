import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadOracleObjectCompileErrors, showsStoredOracleCompileErrors, supportsOracleCompileErrors } from "@/lib/table/oracleObjectCompileErrors";

const mocks = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery: mocks.executeQuery }));

const target = { connectionId: "c1", database: "ORCL", schema: "APP", name: "PKG", objectType: "PACKAGE_BODY" } as const;

beforeEach(() => {
  mocks.executeQuery.mockReset();
});

describe("loadOracleObjectCompileErrors", () => {
  it("only returns diagnostics the dictionary flags ERROR for an INVALID unit", async () => {
    mocks.executeQuery.mockResolvedValue({ rows: [[7, 3, "PLS-00201: identifier 'X' must be declared", "ERROR"]] });

    const messages = await loadOracleObjectCompileErrors(target);

    expect(messages).toEqual([{ attribute: "ERROR", line: 7, position: 3, text: "PLS-00201: identifier 'X' must be declared" }]);
    const sql = String(mocks.executeQuery.mock.calls[0][2]);
    // A warning never makes a compile fail, and a VALID object keeps stale rows from an
    // earlier failed compile; neither may be reported as a current error.
    expect(sql).toContain("E.ATTRIBUTE = 'ERROR'");
    expect(sql).toContain("O.STATUS = 'INVALID'");
    expect(sql).toContain("E.TYPE = 'PACKAGE BODY'");
  });

  it("drops rows without a usable line number", async () => {
    mocks.executeQuery.mockResolvedValue({
      rows: [
        [0, 0, "PL/SQL: Compilation unit analysis terminated", "ERROR"],
        [4, 1, 'PLS-00103: Encountered the symbol "END"', "ERROR"],
      ],
    });

    expect(await loadOracleObjectCompileErrors(target)).toEqual([{ attribute: "ERROR", line: 4, position: 1, text: 'PLS-00103: Encountered the symbol "END"' }]);
  });

  it("issues no query for a kind whose diagnostics another editor owns", async () => {
    // The exclusion is the gate the opening path checks before calling the loader.
    expect(showsStoredOracleCompileErrors("TRIGGER")).toBe(false);
    expect(showsStoredOracleCompileErrors("TYPE")).toBe(false);
    expect(showsStoredOracleCompileErrors("PACKAGE_BODY")).toBe(true);
    expect(await loadOracleObjectCompileErrors({ ...target, schema: "" })).toEqual([]);
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it("is only offered for the Oracle family", () => {
    expect(supportsOracleCompileErrors("oracle")).toBe(true);
    expect(supportsOracleCompileErrors("oceanbase-oracle")).toBe(true);
    expect(supportsOracleCompileErrors("postgres")).toBe(false);
    expect(supportsOracleCompileErrors(undefined)).toBe(false);
  });
});
