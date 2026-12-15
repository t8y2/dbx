import { describe, expect, it } from "vitest";
import { filterSelectableRedisKeyRaws, formatSelectedRedisKeyNamesForCopy, isRedisSearchSelectionContextActive, nextRedisLoadedSelectionAction, summarizeRedisKeySelection } from "../redisKeySelection";

describe("redisKeySelection", () => {
  it("distinguishes loaded selection from full-scan selection when hasMore is true", () => {
    const partialScanAllLoaded = summarizeRedisKeySelection({
      loadedCount: 25,
      selectedCount: 25,
      hasMore: true,
      loadedOnlyScope: false,
    });
    expect(partialScanAllLoaded).toEqual({
      loadedCount: 25,
      selectedCount: 25,
      state: "all",
      allLoadedSelected: true,
      allSelected: false,
      hasUnloadedKeys: true,
    });

    const customGroupingAllLoaded = summarizeRedisKeySelection({
      loadedCount: 25,
      selectedCount: 25,
      hasMore: true,
      loadedOnlyScope: true,
    });
    expect(customGroupingAllLoaded.allSelected).toBe(true);
    expect(customGroupingAllLoaded.hasUnloadedKeys).toBe(false);
  });

  it("handles empty, partial, and clamped selection counts safely", () => {
    expect(summarizeRedisKeySelection({ loadedCount: 0, selectedCount: 3, hasMore: false, loadedOnlyScope: false })).toEqual({
      loadedCount: 0,
      selectedCount: 0,
      state: "none",
      allLoadedSelected: false,
      allSelected: false,
      hasUnloadedKeys: false,
    });

    expect(summarizeRedisKeySelection({ loadedCount: 10, selectedCount: 4, hasMore: false, loadedOnlyScope: false })).toEqual({
      loadedCount: 10,
      selectedCount: 4,
      state: "partial",
      allLoadedSelected: false,
      allSelected: false,
      hasUnloadedKeys: false,
    });

    expect(summarizeRedisKeySelection({ loadedCount: 5, selectedCount: 99, hasMore: false, loadedOnlyScope: false }).selectedCount).toBe(5);
  });

  it("picks the right tri-state toggle action for none, partial, all, and empty states", () => {
    expect(nextRedisLoadedSelectionAction({ loadedCount: 0, allLoadedSelected: false })).toBe("noop");
    expect(nextRedisLoadedSelectionAction({ loadedCount: 12, allLoadedSelected: false })).toBe("select-loaded");
    expect(nextRedisLoadedSelectionAction({ loadedCount: 12, allLoadedSelected: true })).toBe("clear");
  });

  it("filters candidate raw keys to the active selectable set without duplicates", () => {
    const selectable = new Set(["a", "c"]);
    expect(filterSelectableRedisKeyRaws(["a", "b", "c", "a"], selectable)).toEqual(["a", "c"]);
  });

  it("formats selected display key names in rendered list order for clipboard copy", () => {
    const keys = [
      { key_raw: "raw-1", key_display: "order:1001" },
      { key_raw: "raw-2", key_display: "order:1002" },
      { key_raw: "raw-3", key_display: "cache:order:9" },
    ];
    expect(formatSelectedRedisKeyNamesForCopy(keys, new Set(["raw-3", "raw-1"]))).toBe("order:1001\ncache:order:9");
    expect(formatSelectedRedisKeyNamesForCopy(keys, new Set())).toBe("");
  });

  it("activates search selection context only for submitted searches or active filters", () => {
    // Unfiltered browsing
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "key",
        effectivePattern: "*",
        submittedKeyPattern: "*",
        localKeySearchActive: false,
        valueQuery: "",
        searchPending: false,
        hasKeyMetadataFilter: false,
      }),
    ).toBe(false);

    // Unsubmitted key search draft (typed "order" without hitting Enter)
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "key",
        effectivePattern: "*order*",
        submittedKeyPattern: "*",
        localKeySearchActive: false,
        valueQuery: "",
        searchPending: false,
        hasKeyMetadataFilter: false,
      }),
    ).toBe(false);

    // Submitted fuzzy search
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "key",
        effectivePattern: "*order*",
        submittedKeyPattern: "*order*",
        localKeySearchActive: false,
        valueQuery: "",
        searchPending: false,
        hasKeyMetadataFilter: false,
      }),
    ).toBe(true);

    // Live local search on a completed Fetch All snapshot
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "key",
        effectivePattern: "*order*",
        submittedKeyPattern: "*",
        localKeySearchActive: true,
        valueQuery: "",
        searchPending: false,
        hasKeyMetadataFilter: false,
      }),
    ).toBe(true);

    // Value search debouncing vs settled
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "value",
        effectivePattern: "*",
        submittedKeyPattern: "*",
        localKeySearchActive: false,
        valueQuery: "token",
        searchPending: true,
        hasKeyMetadataFilter: false,
      }),
    ).toBe(false);
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "value",
        effectivePattern: "*",
        submittedKeyPattern: "*",
        localKeySearchActive: false,
        valueQuery: "token",
        searchPending: false,
        hasKeyMetadataFilter: false,
      }),
    ).toBe(true);

    // Active metadata filter (e.g. no-expiry or key type)
    expect(
      isRedisSearchSelectionContextActive({
        searchMode: "key",
        effectivePattern: "*",
        submittedKeyPattern: "*",
        localKeySearchActive: false,
        valueQuery: "",
        searchPending: false,
        hasKeyMetadataFilter: true,
      }),
    ).toBe(true);
  });
});
