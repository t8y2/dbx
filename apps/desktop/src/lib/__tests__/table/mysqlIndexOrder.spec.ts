import { describe, expect, it } from "vitest";
import type { ConnectionConfig, IndexInfo } from "@/types/database";
import { createIndexDrafts } from "@/lib/table/tableStructureEditorState";
import { formatIndexKeys, mysqlDraftDirections, mysqlIndexBaselineChanged, mysqlOrderContext, mysqlOrderEditable, updateMysqlIndexKeys } from "@/lib/table/mysqlIndexOrder";

const mysql: ConnectionConfig = { id: "test", name: "mysql", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "", database_info: { productVersion: "8.4.6", serverComment: "MySQL Community Server - GPL" } };
const context = mysqlOrderContext(mysql, "InnoDB");
const mixed: IndexInfo = {
  name: "ix_mix",
  columns: ["tenant_id", "score"],
  is_primary: false,
  is_unique: false,
  index_type: "BTREE",
  key_directions: ["ASC", "DESC"],
  key_is_expression: [false, false],
  visibility: "VISIBLE",
  key_metadata_complete: true,
};

describe("MySQL index order", () => {
  it("keeps the read-only summary independent of whether the key can be edited", () => {
    expect(formatIndexKeys(mixed.columns, mixed.key_directions)).toBe("tenant_id, score DESC");
    expect(formatIndexKeys(["score DESC", "a`b"], ["ASC", "DESC"])).toBe("score DESC, a`b DESC");
    expect(formatIndexKeys(mixed.columns, null)).toBe("tenant_id, score");
    expect(createIndexDrafts([mixed])[0]).not.toHaveProperty("keyDirections");
    expect(mysqlOrderEditable(createIndexDrafts([mixed], true)[0]!, context)).toBe(true);
  });

  it("does not infer native order support from a product label or a similar dialect", () => {
    const draft = createIndexDrafts([mixed], true)[0]!;
    for (const override of [
      { driver_profile: "tidb" },
      { database_info: { productName: "MySQL" } },
      { database_info: { productVersion: "5.7.44" } },
      { database_info: { productVersion: "8.0.30-TiDB" } },
      { database_info: { productVersion: "8.0.36", jdbcVersion: "4" } },
      { database_info: { productVersion: "8.0.19", serverComment: "MariaDB" } },
    ]) {
      expect(mysqlOrderEditable(draft, mysqlOrderContext({ ...mysql, ...override }, "InnoDB"))).toBe(false);
    }
    expect(mysqlOrderEditable(draft, mysqlOrderContext(mysql, "MyISAM"))).toBe(false);
  });

  it("does not guess direction for incomplete definitions or a reordered legacy draft", () => {
    for (const override of [{ visibility: "INVISIBLE" }, { key_metadata_complete: false }, { is_primary: true }, { key_is_expression: [false, true] }, { key_directions: ["DESC"] }, { key_directions: ["ASC", "?"] }]) {
      const index = createIndexDrafts([{ ...mixed, ...override }], true)[0]!;
      expect(index.keyDirections).toBeUndefined();
      expect(mysqlOrderEditable(index, context)).toBe(false);
    }
    const legacy = createIndexDrafts([mixed])[0]!;
    expect(mysqlDraftDirections(legacy)).toEqual(["ASC", "DESC"]);
    legacy.columns.reverse();
    expect(mysqlDraftDirections(legacy)).toBeUndefined();
    expect(mysqlIndexBaselineChanged(mixed, { ...mixed, key_directions: ["ASC", "ASC"] })).toBe(true);
  });

  it("retains the last explicit order on reselection and defaults new keys to ASC", () => {
    const draft = createIndexDrafts([mixed], true)[0]!;
    draft.keyDirections![0] = "DESC";
    updateMysqlIndexKeys(draft, ["score"]);
    updateMysqlIndexKeys(draft, ["score", "new key", "tenant_id"]);
    expect(draft.keyDirections).toEqual(["DESC", "ASC", "DESC"]);
    expect(mixed.key_directions).toEqual(["ASC", "DESC"]);
  });
});
