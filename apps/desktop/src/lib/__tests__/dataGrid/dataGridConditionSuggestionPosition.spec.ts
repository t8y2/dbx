import { describe, expect, test } from "vitest";

import { getDataGridConditionSuggestionPosition, getDataGridConditionSuggestionPreferredWidth } from "@/lib/dataGrid/dataGridConditionSuggestionPosition";

describe("getDataGridConditionSuggestionPosition", () => {
  test("anchors the dropdown to the input instead of the caret", () => {
    const position = getDataGridConditionSuggestionPosition({ left: 120, bottom: 40, width: 420 }, { viewportWidth: 1000 });

    expect(position).toEqual({ left: 120, top: 42, width: 420 });
  });

  test("keeps long history rows inside the viewport", () => {
    const position = getDataGridConditionSuggestionPosition({ left: 780, bottom: 40, width: 420 }, { viewportWidth: 1000 });

    expect(position.left + position.width).toBeLessThanOrEqual(992);
    expect(position.width).toBe(420);
  });

  test("uses a minimum width for narrow inputs", () => {
    const position = getDataGridConditionSuggestionPosition({ left: 20, bottom: 40, width: 120 }, { viewportWidth: 1000 });

    expect(position.width).toBe(180);
  });

  test("widens commented field suggestions within the configured maximum", () => {
    const preferredWidth = getDataGridConditionSuggestionPreferredWidth([
      { value: "customer_external_identifier", kind: "column", comment: "客户外部系统唯一标识" },
      { value: "customer_name", kind: "column", comment: "客户名称" },
    ]);
    const position = getDataGridConditionSuggestionPosition({ left: 120, bottom: 40, width: 220 }, { viewportWidth: 1000, preferredWidth, maxWidth: 600 });

    expect(preferredWidth).toBeGreaterThan(220);
    expect(position.width).toBe(preferredWidth);
    expect(position.width).toBeLessThanOrEqual(600);
  });

  test("sizes mixed columns by the widest field and comment on the same row", () => {
    const short = { value: "customer_id", kind: "column" as const, comment: "客户在外部订单系统中的唯一标识，用于跨系统对账和售后查询" };
    const long = { value: "customer_shipping_address_province", kind: "column" as const, comment: "收货省份" };
    const width = getDataGridConditionSuggestionPreferredWidth([short, long]);
    expect(width).toBeGreaterThan(500);
    expect(width).toBeLessThan(600);
    expect(width).toBe(getDataGridConditionSuggestionPreferredWidth([short]));
    expect(width).toBeGreaterThan(getDataGridConditionSuggestionPreferredWidth([long])!);
  });

  test("limits long comments even when the field is short", () => {
    expect(getDataGridConditionSuggestionPreferredWidth([{ value: "id", kind: "column", comment: "外部标识".repeat(50) }])).toBe(600);
  });

  test("widens commented keyword suggestions within the configured maximum", () => {
    const preferredWidth = getDataGridConditionSuggestionPreferredWidth([{ value: "BETWEEN", kind: "keyword", comment: "BETWEEN ... AND ..." }]);
    expect(preferredWidth).toBeGreaterThanOrEqual(360);
    expect(preferredWidth).toBeLessThanOrEqual(600);
  });

  test("sizes uncommented columns by name and ignores history length", () => {
    expect(
      getDataGridConditionSuggestionPreferredWidth([
        { value: "id", kind: "column" },
        { value: "x".repeat(100), kind: "history" },
      ]),
    ).toBe(360);
    expect(getDataGridConditionSuggestionPreferredWidth([{ value: "a".repeat(45), kind: "column" }])).toBeGreaterThan(360);
    expect(getDataGridConditionSuggestionPreferredWidth([{ value: "列".repeat(40), kind: "column" }])).toBe(600);
  });

  test("keeps normal width for plain keywords and history", () => {
    expect(
      getDataGridConditionSuggestionPreferredWidth([
        { value: "AND", kind: "keyword" },
        { value: "status = 'active'", kind: "history" },
      ]),
    ).toBeUndefined();

    const position = getDataGridConditionSuggestionPosition({ left: 120, bottom: 40, width: 220 }, { viewportWidth: 1000, preferredWidth: undefined, maxWidth: 600 });
    expect(position.width).toBe(220);
  });

  test("caps commented suggestions to both the maximum and the viewport", () => {
    const position = getDataGridConditionSuggestionPosition({ left: 760, bottom: 40, width: 180 }, { viewportWidth: 420, preferredWidth: 800, maxWidth: 600 });

    expect(position.width).toBe(404);
    expect(position.left + position.width).toBeLessThanOrEqual(412);
  });
});
