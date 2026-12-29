import { describe, expect, it } from "vitest";
import type { ConnectionConfig, IndexInfo } from "@/types/database";
import { createIndexDrafts } from "@/lib/table/tableStructureEditorState";
import {
  mysqlPrefixLimit,
  mysqlPrefixEditable,
  mysqlPrefixesValid,
  mysqlHasPrefixes,
  assertMysqlOrderPreview,
  formatIndexKeys,
  mysqlDraftDirections,
  mysqlIndexBaselineChanged,
  mysqlIndexForSql,
  mysqlOrderChanged,
  mysqlOrderContext,
  mysqlOrderEditable,
  updateMysqlIndexKeys,
} from "@/lib/table/mysqlIndexOrder";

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

  it("tracks direction-only changes and restores the original order after moving or reselecting a key", () => {
    const draft = createIndexDrafts([mixed], true)[0]!;
    draft.keyDirections![1] = "ASC";
    expect(mysqlOrderChanged(draft)).toBe(true);
    expect(mysqlIndexForSql(draft, true, context)).toMatchObject({ keyDirections: ["ASC", "ASC"], original: { key_directions: ["ASC", "DESC"] } });
    draft.keyDirections![1] = "DESC";
    expect(mysqlOrderChanged(draft)).toBe(false);
    updateMysqlIndexKeys(draft, ["score", "tenant_id"]);
    expect(formatIndexKeys(draft.columns, draft.keyDirections)).toBe("score DESC, tenant_id");
    updateMysqlIndexKeys(draft, ["tenant_id"]);
    updateMysqlIndexKeys(draft, ["tenant_id", "score"]);
    expect(mysqlOrderChanged(draft)).toBe(false);
    expect(mixed.key_directions).toEqual(["ASC", "DESC"]);
  });

  it("keeps DESC for comment-only changes and rejects a preview from an older SQL provider", () => {
    const draft = createIndexDrafts([mixed])[0]!;
    draft.comment = "probe";
    const request = mysqlIndexForSql(draft, true, context);
    expect(request).toMatchObject({ comment: "probe", keyDirections: ["ASC", "DESC"], mysqlOrderContext: { engine: "InnoDB", version: "8.4.6" } });
    expect(mysqlIndexForSql(request, false, context)).not.toHaveProperty("mysqlOrderContext");
    const legacy = { statements: ["ALTER TABLE users DROP INDEX ix_mix;"], warnings: [] };
    expect(() => assertMysqlOrderPreview(legacy, "unavailable")).toThrow("unavailable");
    expect(() => assertMysqlOrderPreview({ statements: [], warnings: ["incomplete"], mysqlIndexOrderContract: 1 }, "unavailable")).toThrow("incomplete");
    expect(() => assertMysqlOrderPreview({ statements: [], warnings: [], mysqlIndexOrderContract: 1 }, "unavailable")).not.toThrow();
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

describe("MySQL prefix indexes", () => {
  it("distinguishes character lengths from byte limits and keeps unknown index definitions read-only", () => {
    expect(mysqlPrefixLimit("TEXT", "utf8mb4")).toBe(768);
    expect(mysqlPrefixLimit("TEXT(100)", "utf8mb4")).toBe(768);
    expect(mysqlPrefixLimit("TEXT(63)", "utf8mb4")).toBe(63);
    expect(mysqlPrefixLimit("BLOB(100)")).toBe(255);
    expect(mysqlPrefixLimit("BLOB(256)")).toBe(3072);
    expect(mysqlPrefixLimit("VARCHAR(2000)", "utf8mb4", 767)).toBe(191);
    expect(mysqlPrefixLimit("TINYTEXT", "utf8mb4")).toBe(63);
    expect(mysqlPrefixLimit("TINYBLOB", "utf8mb4")).toBe(255);
    expect(mysqlPrefixLimit("VARBINARY(1200)", "utf8mb4", 1000)).toBe(1000);
    expect(mysqlPrefixLimit("varchar(16)", "utf8")).toBe(16);
    const incomplete = { ...mixed, visibility: undefined, key_metadata_complete: false, key_prefix_lengths: [null, 12] };
    const draft = createIndexDrafts([incomplete])[0]!;
    expect(mysqlPrefixEditable(draft, { ...mysql, driver_profile: "polardb" })).toBe(false);
    expect(formatIndexKeys(draft.columns, undefined, draft.keyPrefixLengths)).toBe("tenant_id, score(12)");
  });
  const original = { ...mixed, key_prefix_lengths: [null, 12] };
  it("preserves key identity after reordering and removing a key, without mutating metadata", () => {
    const draft = createIndexDrafts([original], true)[0]!;
    expect(mysqlOrderChanged(draft)).toBe(false);
    updateMysqlIndexKeys(draft, ["score", "tenant_id"]);
    expect(formatIndexKeys(draft.columns, draft.keyDirections, draft.keyPrefixLengths)).toBe("score(12) DESC, tenant_id");
    updateMysqlIndexKeys(draft, ["tenant_id"]);
    updateMysqlIndexKeys(draft, ["tenant_id", "score"]);
    expect(draft.keyPrefixLengths).toEqual([null, 12]);
    draft.keyPrefixLengths![1] = null;
    expect(mysqlHasPrefixes(draft)).toBe(true);
    expect(mysqlOrderChanged(draft)).toBe(true);
    expect(mysqlIndexForSql(draft, true, context).keyPrefixLengths).toEqual([null, null]);
    expect(original.key_prefix_lengths).toEqual([null, 12]);
    expect(mysqlIndexBaselineChanged(original, { ...original, key_prefix_lengths: [null, 10] })).toBe(true);
  });
  it("supports PolarDB and rejects unsupported definitions and invalid lengths", () => {
    const draft = createIndexDrafts([{ ...original, key_directions: ["ASC", "ASC"] }])[0]!;
    expect(mysqlPrefixEditable(draft, { ...mysql, driver_profile: "polardb" })).toBe(true);
    expect(mysqlPrefixEditable(draft, { ...mysql, driver_profile: "tidb" })).toBe(false);
    expect(mysqlPrefixEditable({ ...draft, indexType: "FULLTEXT" }, mysql)).toBe(false);
    expect(mysqlPrefixEditable({ ...draft, original: { ...original, key_is_expression: [false, true] } }, mysql)).toBe(false);
    for (const length of [-1, 0, 1.1, NaN, 17, 3073]) expect(mysqlPrefixesValid({ ...draft, keyPrefixLengths: [null, length] }, () => "VARCHAR(16)")).toBe(false);
    expect(mysqlPrefixesValid(draft, () => "longblob")).toBe(true);
    for (const type of ["CHAR", "NCHAR", "BINARY"]) {
      expect(mysqlPrefixesValid(draft, () => type)).toBe(false);
      expect(mysqlPrefixesValid(draft, () => type + "(12)")).toBe(true);
    }
    for (const type of ["TINYTEXT", "TINYBLOB"]) {
      expect(mysqlPrefixesValid({ ...draft, keyPrefixLengths: [null, 256] }, () => type)).toBe(false);
      expect(mysqlPrefixesValid({ ...draft, keyPrefixLengths: [null, 255] }, () => type)).toBe(true);
    }
    expect(mysqlPrefixesValid(draft, () => "int")).toBe(false);
    expect(mysqlPrefixesValid({ ...draft, keyPrefixLengths: [12] }, () => "text")).toBe(false);
    expect(mysqlIndexForSql(draft, false).keyPrefixLengths).toEqual([null, 12]);
    const compact = mysqlIndexForSql(draft, false, undefined, 767);
    expect(compact.mysqlPrefixByteLimit).toBe(767);
    expect(mysqlIndexForSql(compact, false, undefined, 3072).mysqlPrefixByteLimit).toBe(3072);
    expect(mysqlIndexForSql(compact, false)).not.toHaveProperty("mysqlPrefixByteLimit");
    const legacy = { statements: [], warnings: [], mysqlIndexOrderContract: 1 as const };
    expect(() => assertMysqlOrderPreview(legacy, "upgrade", true)).toThrow("upgrade");
    expect(() => assertMysqlOrderPreview({ ...legacy, mysqlIndexOrderContract: 2 }, "upgrade", true)).not.toThrow();
  });
});
