import { it, expect } from "vitest";
import { calculateDataGridColumnWidth } from "@/lib/dataGrid/dataGridColumnWidth";
import { pinnedFilterActive, pinnedColumnFilters, visiblePinnedColumnFilters } from "@/lib/dataGrid/pinnedColumnFilters";
const options = { hideColumnHeaderActions: false, pinDatabaseColumnFilter: true, pinLocalColumnFilter: true };
it("offers local and supported database filters independently", () => {
  expect(pinnedColumnFilters(options, true)).toEqual(["local", "server"]);
  expect(pinnedColumnFilters(options, false)).toEqual(["local"]);
  expect(pinnedColumnFilters({ ...options, pinLocalColumnFilter: false }, true)).toEqual(["server"]);
  expect(pinnedColumnFilters({ ...options, pinDatabaseColumnFilter: false }, true)).toEqual(["local"]);
  expect(pinnedColumnFilters({ ...options, hideColumnHeaderActions: true }, true)).toEqual([]);
});
it("leaves space for the existing actions on narrow columns", () => {
  const pins = pinnedColumnFilters(options, true);
  expect(visiblePinnedColumnFilters(pins, 50, true)).toEqual([]);
  expect(visiblePinnedColumnFilters(pins, 113, true)).toEqual(pins);
  expect(visiblePinnedColumnFilters(pins, 113, false)).toEqual([]);
  expect(visiblePinnedColumnFilters(pins, 150, false)).toEqual(pins);
});

it("reserves enough automatic width even with no canvas measurement", () => {
  for (const density of ["compact", "standard"] as const) {
    for (const compact of [true, false]) {
      const pins = pinnedColumnFilters(options, true);
      const width = calculateDataGridColumnWidth({ columnName: "i", sampleValues: [], density, compactColumnHeaderActions: compact, pinnedFilterCount: pins.length });
      expect(visiblePinnedColumnFilters(pins, width, compact)).toEqual(pins);
    }
  }
});
it("distinguishes local from server activity even when the other filter is set", () => {
  for (const local of [false, true])
    for (const server of [false, true]) {
      expect(pinnedFilterActive("local", local, server)).toBe(local);
      expect(pinnedFilterActive("server", local, server)).toBe(server);
    }
});
