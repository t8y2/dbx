import { describe, expect, it } from "vitest";
import { buildQueryWithHiddenPrimaryKeys } from "@/lib/sql/editableQueryHiddenKeys";

describe("buildQueryWithHiddenPrimaryKeys", () => {
  it("omits quotes for lowercase highgo primary keys so oracle-compat folding matches", () => {
    const result = buildQueryWithHiddenPrimaryKeys({
      sql: "select int_id, zh_label from RMS_DATA_PHYPORT where related_device = 1",
      databaseType: "highgo",
      primaryKeys: ["stateflag"],
      existingResultNames: ["int_id", "zh_label"],
    });

    expect(result?.sql).toBe('select int_id, zh_label, stateflag AS "__DBX_PK_0" from RMS_DATA_PHYPORT where related_device = 1');
  });

  it("keeps dialect quotes for other databases", () => {
    const result = buildQueryWithHiddenPrimaryKeys({
      sql: "select name from items",
      databaseType: "postgres",
      primaryKeys: ["id"],
      existingResultNames: ["name"],
    });

    expect(result?.sql).toBe('select name, "id" AS "__DBX_PK_0" from items');
  });

  it("still quotes highgo primary keys that need case preservation", () => {
    const result = buildQueryWithHiddenPrimaryKeys({
      sql: "select name from items",
      databaseType: "highgo",
      primaryKeys: ["MixedCase"],
      existingResultNames: ["name"],
    });

    expect(result?.sql).toBe('select name, "MixedCase" AS "__DBX_PK_0" from items');
  });
});
