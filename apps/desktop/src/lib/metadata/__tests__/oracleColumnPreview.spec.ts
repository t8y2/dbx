import { describe, it, expect } from "vitest";
import { oracleColumnPreview } from "@/lib/metadata/oracleColumnPreview";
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
