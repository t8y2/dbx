import { describe, expect, it } from "vitest";
import {
  DATA_GRID_COLUMN_COLOR_IDS,
  DATA_GRID_COLUMN_COLOR_PALETTE,
  DEFAULT_NOT_NULL_COLUMN_COLOR,
  DEFAULT_PRIMARY_KEY_COLUMN_COLOR,
  dataGridColumnColorSwatch,
  normalizeDataGridColumnColor,
  normalizeDataGridColumnColors,
  resolveDataGridColumnColorFill,
  resolveDataGridColumnColorFills,
  sameDataGridColumnColor,
  withDataGridColumnColors,
  type DataGridStructuralColumnColorRules,
} from "../dataGridColumnColor";

const rulesOff: DataGridStructuralColumnColorRules = { primaryKeyEnabled: false, primaryKeyColor: "", notNullEnabled: false, notNullColor: "" };

describe("normalizeDataGridColumnColor", () => {
  it("accepts palette ids, hex strings and persisted objects", () => {
    expect(normalizeDataGridColumnColor("blue")).toEqual({ kind: "palette", id: "blue" });
    expect(normalizeDataGridColumnColor("#ABC")).toEqual({ kind: "custom", hex: "#aabbcc" });
    expect(normalizeDataGridColumnColor({ kind: "palette", id: "teal" })).toEqual({ kind: "palette", id: "teal" });
    expect(normalizeDataGridColumnColor({ kind: "custom", hex: "#112233" })).toEqual({ kind: "custom", hex: "#112233" });
  });

  it("rejects unknown ids, malformed hex and foreign shapes", () => {
    expect(normalizeDataGridColumnColor("magenta")).toBeNull();
    expect(normalizeDataGridColumnColor("#12")).toBeNull();
    expect(normalizeDataGridColumnColor({ kind: "palette", id: "nope" })).toBeNull();
    expect(normalizeDataGridColumnColor({ kind: "custom", hex: "red" })).toBeNull();
    expect(normalizeDataGridColumnColor(42)).toBeNull();
    expect(normalizeDataGridColumnColor(null)).toBeNull();
  });

  it("drops unusable entries from a persisted map and ignores non-objects", () => {
    expect(normalizeDataGridColumnColors({ id: "red", name: { kind: "custom", hex: "#000" }, bad: "nope", "": "blue" })).toEqual({
      id: { kind: "palette", id: "red" },
      name: { kind: "custom", hex: "#000000" },
    });
    expect(normalizeDataGridColumnColors(["red"])).toEqual({});
    expect(normalizeDataGridColumnColors(undefined)).toEqual({});
  });
});

describe("resolveDataGridColumnColorFill", () => {
  it("uses the palette tint for the active theme", () => {
    for (const id of DATA_GRID_COLUMN_COLOR_IDS) {
      expect(resolveDataGridColumnColorFill({ kind: "palette", id }, false)).toBe(DATA_GRID_COLUMN_COLOR_PALETTE[id].light);
      expect(resolveDataGridColumnColorFill({ kind: "palette", id }, true)).toBe(DATA_GRID_COLUMN_COLOR_PALETTE[id].dark);
    }
  });

  it("applies a translucent alpha to custom colors so text stays legible", () => {
    expect(resolveDataGridColumnColorFill({ kind: "custom", hex: "#ff0000" }, false)).toBe("rgba(255, 0, 0, 0.22)");
    expect(resolveDataGridColumnColorFill({ kind: "custom", hex: "#00ff00" }, true)).toBe("rgba(0, 255, 0, 0.28)");
  });

  it("exposes a solid swatch for menus", () => {
    expect(dataGridColumnColorSwatch({ kind: "palette", id: "green" })).toBe(DATA_GRID_COLUMN_COLOR_PALETTE.green.swatch);
    expect(dataGridColumnColorSwatch({ kind: "custom", hex: "#123456" })).toBe("#123456");
  });
});

describe("resolveDataGridColumnColorFills", () => {
  const columns = ["id", "name", "email", "note"];
  const base = {
    columnCount: columns.length,
    columnKeyAt: (index: number) => columns[index],
    isPrimaryKeyColumn: (index: number) => index === 0,
    isNotNullColumn: (index: number) => index <= 2,
    isDark: false,
  };

  it("returns an empty map when nothing is configured", () => {
    expect(resolveDataGridColumnColorFills({ ...base, manualColors: {}, rules: rulesOff }).size).toBe(0);
  });

  it("prefers manual colors, then the primary-key rule, then the NOT NULL rule", () => {
    const fills = resolveDataGridColumnColorFills({
      ...base,
      manualColors: { email: { kind: "palette", id: "purple" }, id: { kind: "palette", id: "red" } },
      rules: { primaryKeyEnabled: true, primaryKeyColor: "", notNullEnabled: true, notNullColor: "" },
    });
    expect(fills.get(0)).toBe(DATA_GRID_COLUMN_COLOR_PALETTE.red.light); // manual beats PK
    expect(fills.get(1)).toBe(resolveDataGridColumnColorFill(DEFAULT_NOT_NULL_COLUMN_COLOR, false)); // NOT NULL rule
    expect(fills.get(2)).toBe(DATA_GRID_COLUMN_COLOR_PALETTE.purple.light); // manual beats NOT NULL
    expect(fills.has(3)).toBe(false); // nullable, uncolored
  });

  it("lets the PK rule beat the NOT NULL rule and honors configured rule colors", () => {
    const fills = resolveDataGridColumnColorFills({
      ...base,
      manualColors: {},
      rules: { primaryKeyEnabled: true, primaryKeyColor: "#ff8800", notNullEnabled: true, notNullColor: "teal" },
    });
    expect(fills.get(0)).toBe("rgba(255, 136, 0, 0.22)");
    expect(fills.get(1)).toBe(DATA_GRID_COLUMN_COLOR_PALETTE.teal.light);
  });

  it("falls back to the default rule color when the configured one is unusable", () => {
    const fills = resolveDataGridColumnColorFills({
      ...base,
      manualColors: {},
      rules: { primaryKeyEnabled: true, primaryKeyColor: "not-a-color", notNullEnabled: false, notNullColor: "" },
    });
    expect(fills.get(0)).toBe(resolveDataGridColumnColorFill(DEFAULT_PRIMARY_KEY_COLUMN_COLOR, false));
    expect(fills.size).toBe(1);
  });

  it("resolves dark-theme tints when asked", () => {
    const fills = resolveDataGridColumnColorFills({ ...base, isDark: true, manualColors: { name: { kind: "palette", id: "blue" } }, rules: rulesOff });
    expect(fills.get(1)).toBe(DATA_GRID_COLUMN_COLOR_PALETTE.blue.dark);
  });
});

describe("withDataGridColumnColors / sameDataGridColumnColor", () => {
  it("applies and removes colors without mutating the input", () => {
    const original = { a: { kind: "palette", id: "red" } as const };
    const applied = withDataGridColumnColors(original, ["b", ""], { kind: "palette", id: "blue" });
    expect(applied).toEqual({ a: { kind: "palette", id: "red" }, b: { kind: "palette", id: "blue" } });
    expect(original).toEqual({ a: { kind: "palette", id: "red" } });
    expect(withDataGridColumnColors(applied, ["a", "missing"], null)).toEqual({ b: { kind: "palette", id: "blue" } });
  });

  it("compares palette ids and custom hex case-insensitively", () => {
    expect(sameDataGridColumnColor({ kind: "palette", id: "red" }, { kind: "palette", id: "red" })).toBe(true);
    expect(sameDataGridColumnColor({ kind: "palette", id: "red" }, { kind: "palette", id: "blue" })).toBe(false);
    expect(sameDataGridColumnColor({ kind: "custom", hex: "#ABCDEF" }, { kind: "custom", hex: "#abcdef" })).toBe(true);
    expect(sameDataGridColumnColor({ kind: "custom", hex: "#abcdef" }, { kind: "palette", id: "red" })).toBe(false);
    expect(sameDataGridColumnColor(null, null)).toBe(true);
    expect(sameDataGridColumnColor(null, { kind: "palette", id: "red" })).toBe(false);
  });
});
