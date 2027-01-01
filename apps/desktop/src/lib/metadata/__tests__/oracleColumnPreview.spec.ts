import { beforeEach, describe, it, expect, vi } from "vitest";
import { oracleColumnPreview, loadOracleColumnPreview } from "@/lib/metadata/oracleColumnPreview";
import type { ColumnInfo } from "@/types/database";

const amount: ColumnInfo = { name: 'A"M', data_type: "NUMBER", numeric_precision: 12, numeric_scale: 3, is_nullable: false, column_default: "0", is_primary_key: false, extra: null };
describe("从Oracle字段读取参考结构", () => {
  it("保留标识符边界、数字精度、默认表达式与字段顺序", () => {
    const preview = oracleColumnPreview("App.Name", 'Order"Log', [amount, { ...amount, name: "TS", data_type: "DATE", column_default: "SYSDATE", is_nullable: true }]);
    expect(preview).toContain('CREATE TABLE "App.Name"."Order""Log"');
    expect(preview).toMatch(/"A""M" NUMBER\(12,\s*3\) DEFAULT 0 NOT NULL,/i);
    expect(preview).toContain('"TS" DATE DEFAULT SYSDATE');
    expect(preview).not.toContain("PRIMARY KEY");
  });
  it("逐行注释参考文本，包括多行默认值", () => {
    const preview = oracleColumnPreview("APP", "T", [{ ...amount, column_default: "'one\r\ntwo'" }]);
    expect(preview?.split("\n").every((line) => line.startsWith("-- "))).toBe(true);
  });
  it("拒绝空结果、视图和指向其他模式或表的元数据", () => {
    for (const columns of [[], [{ ...amount, resolved_schema: "OTHER" }], [{ ...amount, resolved_table: "OTHER" }], [{ ...amount, resolved_object_type: "VIEW" }]]) expect(oracleColumnPreview("APP", "T", columns)).toBeNull();
  });
});

const db = vi.hoisted(() => ({ executeQuery: vi.fn(), getColumns: vi.fn() }));
vi.mock("@/lib/backend/api", () => db);
describe("Oracle 参考结构的字典身份", () => {
  const read = () => loadOracleColumnPreview("conn", "demo", "hr", "employees", undefined, () => true);
  beforeEach(() => {
    vi.resetAllMocks();
    db.getColumns.mockResolvedValue([amount]);
  });
  it("查询目标按字典确认的真实名称读取，无需字段返回对象类型", async () => {
    db.executeQuery.mockResolvedValue({ rows: [["HR", "EMPLOYEES", "TABLE"]] });
    expect(await read()).toContain('CREATE TABLE "HR"."EMPLOYEES"');
    expect(db.getColumns).toHaveBeenCalledWith("conn", "demo", "HR", "EMPLOYEES", undefined);
  });
  it("混合大小写名称精确读取且字典过滤正确转义", async () => {
    db.executeQuery.mockResolvedValue({ rows: [["O'wner", "Mixed", "TABLE"]] });
    expect(await loadOracleColumnPreview("conn", "demo", "O'wner", "Mixed", undefined, () => true)).toContain('CREATE TABLE "O\'wner"."Mixed"');
    expect(db.executeQuery.mock.calls[0][2]).toContain("'O''wner'");
    expect(db.getColumns).toHaveBeenCalledWith("conn", "demo", "O'wner", "Mixed", undefined, undefined, undefined, true);
  });
  it("拒绝视图、混合身份、未知类型和不完整目录结果", async () => {
    for (const result of [
      { rows: [["HR", "EMPLOYEES", "VIEW"]] },
      {
        rows: [
          ["HR", "EMPLOYEES", "TABLE"],
          ["HR", "EMPLOYEES", "MATERIALIZED VIEW"],
        ],
      },
      {
        rows: [
          ["HR", "EMPLOYEES", "TABLE"],
          ["hr", "employees", "TABLE"],
        ],
      },
      { rows: [["HR", "EMPLOYEES", null]] },
      { rows: [["HR", "EMPLOYEES", "TABLE"]], truncated: true },
    ]) {
      db.executeQuery.mockResolvedValue(result);
      expect(await read()).toBeNull();
    }
    expect(db.getColumns).not.toHaveBeenCalled();
  });
  it("切换目标后不再读取旧表字段", async () => {
    db.executeQuery.mockResolvedValue({ rows: [["HR", "EMPLOYEES", "TABLE"]] });
    expect(await loadOracleColumnPreview("conn", "demo", "hr", "employees", undefined, () => false)).toBeNull();
    expect(db.getColumns).not.toHaveBeenCalled();
  });
});
