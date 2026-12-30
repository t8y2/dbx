import { expect, it } from "vitest";
import { oracleCatalogQuery, readOracleCatalog, oracleCatalogDifferences, type CatalogSnapshot } from "@/lib/schema/oracleCatalogComparison";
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
