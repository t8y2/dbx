import { expect, it } from "vitest";
import { loadOracleCatalog, oracleCatalogQuery, readOracleCatalog, oracleCatalogDifferences, type CatalogSnapshot } from "@/lib/schema/oracleCatalogComparison";
const synonyms: CatalogSnapshot = { columns: ["dbx_scope", "dbx_owner", "dbx_name", "dbx_target_owner", "dbx_target", "dbx_link", "dbx_total"], rows: [["Mixed", "Mixed", 'a".b', "Other", "t", "REMOTE", "1"]] };
const grants: CatalogSnapshot = { columns: ["DBX_SCOPE", "DBX_OWNER", "DBX_NAME", "DBX_GRANTOR", "DBX_GRANTEE", "DBX_PRIVILEGE", "DBX_GRANTABLE", "DBX_HIERARCHY", "DBX_TOTAL"], rows: [["Mixed", "Mixed", "orders", "owner", "Reader", "SELECT", "YES", "NO", 1]] };
it("uses read-only Oracle 11g owner metadata and limits grants to tables", () => {
  const sql = oracleCatalogQuery("O'Brien", "grants");
  expect(sql).toContain("FROM SYS.ALL_TAB_PRIVS");
  expect(sql).toContain("JOIN SYS.ALL_TABLES");
  expect(sql).toContain("TABLE_SCHEMA = 'O''Brien'");
  expect(sql).not.toMatch(/USER_TAB_PRIVS|FETCH FIRST|;/i);
  expect(oracleCatalogQuery("Mixed", "synonyms")).toContain("SYS.ALL_SYNONYMS");
  expect(() => oracleCatalogQuery("", "grants")).toThrow();
});
it("preserves case, quoted identifiers, differing target owners and database links", () => {
  const left = readOracleCatalog(synonyms, "Mixed", "synonyms")!;
  const right = readOracleCatalog({ ...synonyms, rows: [["B", "B", 'a".b', "OTHER", "t", null, 1]] }, "B", "synonyms")!;
  expect(oracleCatalogDifferences(left, right)).toEqual([{ label: '"a"".b"', source: '"Other"."t"@"REMOTE"', target: '"OTHER"."t"' }]);
  expect(oracleCatalogDifferences(left, left)).toEqual([]);
});
it("compares grant option and hierarchy even for the same grantee and privilege", () => {
  const left = readOracleCatalog(grants, "Mixed", "grants")!;
  const right = readOracleCatalog({ ...grants, rows: [["Mixed", "Mixed", "orders", "owner", "Reader", "SELECT", "NO", "YES", 1]] }, "Mixed", "grants")!;
  expect(oracleCatalogDifferences(left, right)).toMatchObject([{ source: expect.stringContaining("GRANTABLE=YES"), target: expect.stringContaining("HIERARCHY=YES") }]);
  const empty = readOracleCatalog({ ...grants, rows: [["Mixed", null, null, null, null, null, null, null, 0]] }, "Mixed", "grants")!;
  expect(oracleCatalogDifferences(left, empty)).toMatchObject([{ target: undefined }]);
});
it("refuses missing, truncated, ambiguous or cross-owner JDBC data", () => {
  const read = (patch: Partial<CatalogSnapshot>) => readOracleCatalog({ ...synonyms, ...patch }, "Mixed", "synonyms");
  for (const patch of [
    { rows: [] },
    { has_more: true },
    { truncated: true },
    { page_has_more: true },
    { execution_error: true as const },
    { columns: ["a"] },
    { rows: [["Mixed", "another", "s", "b", "t", null, 1]] },
    { rows: [["Mixed", "Mixed", "s", "b", "t", null, 2]] },
    { rows: Array(2).fill(["Mixed", "Mixed", "s", "b", "t", null, 2]) },
  ])
    expect(read(patch)).toBeUndefined();
});

it("prefers DBA metadata and joins direct grants by DBA_TAB_PRIVS.OWNER", async () => {
  const result = await loadOracleCatalog("Mixed", "grants", async (sql) => {
    expect(sql).toContain("FROM SYS.DBA_TAB_PRIVS");
    expect(sql).toContain("JOIN SYS.DBA_TABLES t ON t.OWNER=p.OWNER");
    expect(sql).not.toContain("TABLE_SCHEMA");
    return grants;
  });
  expect(result?.limited).toBe(false);
  expect(result?.entries.size).toBe(1);
});
it.each(["throw", "result"])("marks an empty ALL_SYNONYMS fallback as limited after a permission error (%s)", async (mode) => {
  const calls: string[] = [];
  const result = await loadOracleCatalog("Mixed", "synonyms", async (sql) => {
    calls.push(sql);
    if (sql.includes("DBA_SYNONYMS")) {
      if (mode === "throw") throw new Error("ORA-00942: table not found");
      return { ...synonyms, execution_error: true, error: { version: 1, code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", messageParams: {}, source: "jdbcAgent", operationOutcome: "unknown", diagnostics: { vendorCode: 1031 } } };
    }
    return { ...synonyms, rows: [["Mixed", null, null, null, null, null, 0]] };
  });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toContain("SYS.ALL_SYNONYMS");
  expect(result?.limited).toBe(true);
  expect(result?.entries.size).toBe(0);
});
it("never retries incomplete results or cancelled reads under a less complete scope", async () => {
  let calls = 0;
  expect(
    await loadOracleCatalog("Mixed", "synonyms", async () => {
      calls++;
      return { ...synonyms, truncated: true };
    }),
  ).toBeUndefined();
  await expect(
    loadOracleCatalog("Mixed", "synonyms", async () => {
      calls++;
      throw new Error("ORA-01013: cancelled");
    }),
  ).rejects.toThrow("cancelled");
  expect(calls).toBe(2);
});
