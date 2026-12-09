import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOT_NULL_COLUMN_TINT,
  domCellShowsColumnColor,
  isDataGridNotNullColumn,
  type DataGridDomCellColorState,
  DEFAULT_PRIMARY_KEY_COLUMN_TINT,
  parseHexColor,
  resolveDataGridColumnColorFills,
  resolveStructuralColumnColorFill,
  type DataGridStructuralColumnColorRules,
} from "../dataGridColumnColor";

const rulesOff: DataGridStructuralColumnColorRules = { primaryKeyEnabled: false, primaryKeyColor: "", notNullEnabled: false, notNullColor: "" };

describe("parseHexColor", () => {
  it("parses 3- and 6-digit hex with or without #", () => {
    expect(parseHexColor("#abc")).toEqual({ r: 170, g: 187, b: 204 });
    expect(parseHexColor("112233")).toEqual({ r: 17, g: 34, b: 51 });
  });

  it("rejects anything else", () => {
    expect(parseHexColor("")).toBeNull();
    expect(parseHexColor("#12")).toBeNull();
    expect(parseHexColor("yellow")).toBeNull();
  });
});

describe("resolveStructuralColumnColorFill", () => {
  it("uses the default tint for the theme when no custom color is set", () => {
    expect(resolveStructuralColumnColorFill("", DEFAULT_PRIMARY_KEY_COLUMN_TINT, false)).toBe(DEFAULT_PRIMARY_KEY_COLUMN_TINT.light);
    expect(resolveStructuralColumnColorFill("", DEFAULT_PRIMARY_KEY_COLUMN_TINT, true)).toBe(DEFAULT_PRIMARY_KEY_COLUMN_TINT.dark);
    expect(resolveStructuralColumnColorFill("not-a-color", DEFAULT_NOT_NULL_COLUMN_TINT, true)).toBe(DEFAULT_NOT_NULL_COLUMN_TINT.dark);
  });

  it("makes a custom hex translucent so cell text stays readable", () => {
    expect(resolveStructuralColumnColorFill("#ff0000", DEFAULT_PRIMARY_KEY_COLUMN_TINT, false)).toBe("rgba(255, 0, 0, 0.22)");
    expect(resolveStructuralColumnColorFill("#ff0000", DEFAULT_PRIMARY_KEY_COLUMN_TINT, true)).toBe("rgba(255, 0, 0, 0.28)");
  });
});

describe("resolveDataGridColumnColorFills", () => {
  const base = {
    columnCount: 4,
    isPrimaryKeyColumn: (index: number) => index === 0,
    isNotNullColumn: (index: number) => index === 0 || index === 2,
    isDark: false,
  };

  it("returns an empty map when both rules are off", () => {
    expect(resolveDataGridColumnColorFills({ ...base, rules: rulesOff }).size).toBe(0);
  });

  it("tints primary-key columns when that rule is on", () => {
    const fills = resolveDataGridColumnColorFills({ ...base, rules: { ...rulesOff, primaryKeyEnabled: true } });
    expect([...fills.entries()]).toEqual([[0, DEFAULT_PRIMARY_KEY_COLUMN_TINT.light]]);
  });

  it("tints NOT NULL columns when that rule is on", () => {
    const fills = resolveDataGridColumnColorFills({ ...base, rules: { ...rulesOff, notNullEnabled: true } });
    expect([...fills.entries()]).toEqual([
      [0, DEFAULT_NOT_NULL_COLUMN_TINT.light],
      [2, DEFAULT_NOT_NULL_COLUMN_TINT.light],
    ]);
  });

  it("lets the primary-key rule win over the NOT NULL rule", () => {
    const fills = resolveDataGridColumnColorFills({ ...base, isDark: true, rules: { primaryKeyEnabled: true, primaryKeyColor: "", notNullEnabled: true, notNullColor: "#00ff00" } });
    expect(fills.get(0)).toBe(DEFAULT_PRIMARY_KEY_COLUMN_TINT.dark);
    expect(fills.get(2)).toBe("rgba(0, 255, 0, 0.28)");
    expect(fills.has(1)).toBe(false);
    expect(fills.has(3)).toBe(false);
  });
});

describe("domCellShowsColumnColor", () => {
  const idle: DataGridDomCellColorState = {
    selected: false,
    rowSelected: false,
    dirty: false,
    deleted: false,
    editing: false,
    crosshairColumn: false,
    searchMatch: false,
    currentSearchMatch: false,
    duplicateHighlight: false,
    nullHighlight: false,
  };

  it("shows the column color on an idle cell", () => {
    expect(domCellShowsColumnColor(idle)).toBe(true);
  });

  it.each(Object.keys(idle) as Array<keyof DataGridDomCellColorState>)("steps aside while the cell is %s", (state) => {
    expect(domCellShowsColumnColor({ ...idle, [state]: true })).toBe(false);
  });
});

describe("isDataGridNotNullColumn", () => {
  it("is true only for columns whose metadata says they are not nullable", () => {
    expect(isDataGridNotNullColumn({ is_nullable: false })).toBe(true);
    expect(isDataGridNotNullColumn({ is_nullable: true })).toBe(false);
  });

  it("does not tint columns without metadata", () => {
    expect(isDataGridNotNullColumn(undefined)).toBe(false);
  });
});
