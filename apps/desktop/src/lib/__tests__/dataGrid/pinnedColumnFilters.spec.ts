import { it, expect } from "vitest";
import { pinnedColumnFilters, visiblePinnedColumnFilters } from "@/lib/dataGrid/pinnedColumnFilters";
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
