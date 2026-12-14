// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTION_PICKER_FAVORITES_STORAGE_KEY, loadConnectionPickerFavorites, normalizeConnectionPickerFavorites, saveConnectionPickerFavorites, toggleConnectionPickerFavorite } from "../connectionPickerFavorites";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("normalizeConnectionPickerFavorites", () => {
  it("trims, drops blanks and non-strings, and de-duplicates while keeping order", () => {
    expect(normalizeConnectionPickerFavorites([" postgres", "mysql", "", "  ", 42, null, "postgres", "redis"])).toEqual(["postgres", "mysql", "redis"]);
  });

  it("returns an empty list for non-array values", () => {
    expect(normalizeConnectionPickerFavorites("mysql")).toEqual([]);
    expect(normalizeConnectionPickerFavorites({ 0: "mysql" })).toEqual([]);
    expect(normalizeConnectionPickerFavorites(null)).toEqual([]);
  });
});

describe("connection picker favorites storage", () => {
  it("returns an empty list when nothing is stored", () => {
    expect(loadConnectionPickerFavorites()).toEqual([]);
  });

  it("falls back to an empty list for corrupted JSON", () => {
    localStorage.setItem(CONNECTION_PICKER_FAVORITES_STORAGE_KEY, "{not json");
    expect(loadConnectionPickerFavorites()).toEqual([]);
  });

  it("round-trips saved favorites in order", () => {
    expect(saveConnectionPickerFavorites(["redis", "postgres", "mysql"])).toBe(true);
    expect(loadConnectionPickerFavorites()).toEqual(["redis", "postgres", "mysql"]);
  });

  it("normalizes before writing", () => {
    saveConnectionPickerFavorites([" mysql ", "mysql", "", 7 as unknown as string]);
    expect(JSON.parse(localStorage.getItem(CONNECTION_PICKER_FAVORITES_STORAGE_KEY)!)).toEqual(["mysql"]);
  });

  it("degrades to an empty list when storage throws", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage disabled");
      },
    });
    expect(loadConnectionPickerFavorites()).toEqual([]);
  });

  it("reports failure instead of throwing when writing is unavailable", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("localStorage", {
      setItem: () => {
        throw new Error("quota exceeded");
      },
    });
    expect(saveConnectionPickerFavorites(["mysql"])).toBe(false);
  });
});

describe("toggleConnectionPickerFavorite", () => {
  it("appends a new favorite at the end", () => {
    expect(toggleConnectionPickerFavorite(["postgres"], "mysql")).toEqual(["postgres", "mysql"]);
  });

  it("removes an existing favorite and ignores duplicates in the input", () => {
    expect(toggleConnectionPickerFavorite(["postgres", "mysql", "postgres"], "postgres")).toEqual(["mysql"]);
  });

  it("does not mutate the input list", () => {
    const favorites = ["postgres"];
    toggleConnectionPickerFavorite(favorites, "mysql");
    expect(favorites).toEqual(["postgres"]);
  });
});
