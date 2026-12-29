import { describe, expect, it } from "vitest";
import { createPastedColumnDrafts, parseTableColumnDefinitions, planTableColumnPaste, prepareTableColumnPaste } from "@/lib/table/tableColumnDefinitionPaste";

describe("table column paste default literals", () => {
  it.each([
    ["FLOAT", "1e3"],
    ["DOUBLE", "-1.2E-3"],
    ["FLOAT", "+.5e+3"],
    ["FLOAT", ".5e-3"],
    ["DOUBLE", "1.e3"],
    ["DECIMAL(10,2)", ".5"],
    ["DECIMAL(10,2)", "-.5"],
    ["DECIMAL(10,2)", "1."],
    ["BIGINT UNSIGNED", "18446744073709551615"],
    ["BIT(1)", "b'0'"],
    ["BIT(4)", "B'0010'"],
    ["BIT(4)", "0b0010"],
    ["FLOAT", "(1e3 + .5e-3)"],
    ["BIT(4)", "(b'01' | 0b10)"],
  ])("preserves %s DEFAULT %s in a mixed batch and its drafts", (type, value) => {
    const result = parseTableColumnDefinitions(`id INT DEFAULT 0, value ${type} DEFAULT ${value} COMMENT 'Value', created_at DATETIME DEFAULT CURRENT_TIMESTAMP`);
    expect(result.diagnostics).toEqual([]);
    expect(result.columns).toHaveLength(3);
    expect(result.columns[1]).toMatchObject({ dataType: type, defaultValue: value, comment: "Value" });
    let id = 0;
    const drafts = createPastedColumnDrafts(result.columns, () => String(++id));
    expect(drafts[1]).toMatchObject({ id: "new:2", defaultValue: value });
    expect(drafts[1].original).toBeUndefined();
  });

  it.each(["1e", "1e+", "1.2.3", ".", "1 e3", "1/* gap */e3", ". 5", "b'02'", "b '0'", "0b2", "0b 01", "1; DROP TABLE users", "(1e3 +)", "(. 5)", "(1e+)"])("rejects malformed or separated literal %s atomically", (value) => {
    const result = parseTableColumnDefinitions(`id INT, value FLOAT DEFAULT ${value}`);
    expect(result.columns).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
  });

  it("still accepts the issue example and rejects duplicate names", () => {
    const sql = `create_time datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
      update_time datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
      delete_time INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '删除时间，Unix秒级时间戳，0表示未删除',
      created_by BIGINT NULL COMMENT '创建操作人ID',
      updated_by BIGINT NULL COMMENT '最后修改操作人ID'`;
    const result = parseTableColumnDefinitions(sql);
    expect(result.diagnostics).toEqual([]);
    expect(result.columns).toHaveLength(5);
    expect(result.columns[1].extra.onUpdateCurrentTimestamp).toBe(true);
    expect(parseTableColumnDefinitions(sql, ["CREATE_TIME"])).toMatchObject({ columns: [], diagnostics: [{ code: "duplicate" }] });
  });
});

describe("clipboard replacement", () => {
  const draft = {
    ...createPastedColumnDrafts(parseTableColumnDefinitions("UserId int NOT NULL COMMENT 'old'").columns, () => "1")[0]!,
    id: "existing:UserId",
    original: { name: "UserId", data_type: "int", is_nullable: false, is_primary_key: true, column_default: null, comment: "old", extra: null },
    originalPosition: 2,
    isPrimaryKey: true,
  };
  const text = "ALTER TABLE `source` ADD COLUMN `userid` BIGINT NOT NULL COMMENT 'new'; ALTER TABLE `source` ADD COLUMN title VARCHAR(120);";

  it("requires exact confirmation and preserves identity, primary key and original position", () => {
    const plan = planTableColumnPaste(text, [draft]);
    expect(plan.replacements.get("userid")).toBe(draft);
    expect(prepareTableColumnPaste(text, [draft], "", () => "unexpected")).toBeUndefined();
    const changes = prepareTableColumnPaste(text, [draft], plan.confirmation, () => "2");
    expect(changes?.replacements.get(draft.id)).toEqual({ ...draft, dataType: "BIGINT", comment: "new" });
    expect(changes?.additions).toMatchObject([{ name: "title", id: "new:2", dataType: "VARCHAR(120)" }]);
    expect(draft.comment).toBe("old");
  });

  it("does not reuse consent after source or target changes", () => {
    const { confirmation } = planTableColumnPaste(text, [draft]);
    expect(prepareTableColumnPaste(text.replace("BIGINT", "INT"), [draft], confirmation, () => "2")).toBeUndefined();
    expect(prepareTableColumnPaste(text, [{ ...draft, comment: "edited" }], confirmation, () => "2")).toBeUndefined();
    expect(prepareTableColumnPaste(text, [], confirmation, () => "2")).toBeUndefined();
  });

  it("keeps new-only paste immediate and rejects ambiguous, dropped, generated and nullable primary targets atomically", () => {
    expect(prepareTableColumnPaste("title VARCHAR(20)", [draft], "", () => "3")?.additions).toMatchObject([{ id: "new:3", name: "title" }]);
    for (const existing of [[draft, draft], [{ ...draft, markedForDrop: true }], [{ ...draft, name: "renamed" }], [{ ...draft, extra: { generated: { expression: "2+2" } } }]]) {
      expect(planTableColumnPaste(text, existing).columns).toHaveLength(0);
    }
    expect(planTableColumnPaste("title TEXT,\nuserid INT", [draft]).diagnostics).toEqual([{ code: "nullablePrimaryKey", line: 2, column: 1, detail: "userid" }]);
    for (const invalid of ["userid INT NULL, title TEXT", "userid INT NOT NULL, UserId INT NOT NULL", "userid INT NOT NULL, title TEXT; DROP TABLE users"]) {
      expect(planTableColumnPaste(invalid, [draft]).columns).toHaveLength(0);
    }
  });
});
