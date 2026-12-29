import { test } from "vitest";
import assert from "node:assert/strict";
import { filterSelectableRedisKeyRaws, formatSelectedRedisKeyNamesForCopy, isRedisSearchSelectionContextActive, nextRedisLoadedSelectionAction, summarizeRedisKeySelection } from "../../apps/desktop/src/lib/redis/redisKeySelection.ts";

test("summarizeRedisKeySelection keeps loaded matches distinct from unloaded SCAN results", () => {
  const summary = summarizeRedisKeySelection({
    loadedCount: 40,
    selectedCount: 40,
    hasMore: true,
    loadedOnlyScope: false,
  });

  assert.equal(summary.state, "all");
  assert.equal(summary.allLoadedSelected, true);
  assert.equal(summary.allSelected, false);
  assert.equal(summary.hasUnloadedKeys, true);
});

test("nextRedisLoadedSelectionAction toggles between selecting loaded keys and clearing", () => {
  assert.equal(nextRedisLoadedSelectionAction({ loadedCount: 0, allLoadedSelected: false }), "noop");
  assert.equal(nextRedisLoadedSelectionAction({ loadedCount: 15, allLoadedSelected: false }), "select-loaded");
  assert.equal(nextRedisLoadedSelectionAction({ loadedCount: 15, allLoadedSelected: true }), "clear");
});

test("filterSelectableRedisKeyRaws drops keys outside the active filter projection", () => {
  const selectable = new Set(["k1", "k3"]);
  assert.deepEqual(filterSelectableRedisKeyRaws(["k1", "k2", "k3", "k1"], selectable), ["k1", "k3"]);
});

test("formatSelectedRedisKeyNamesForCopy exports display names in visible order", () => {
  const keys = [
    { key_raw: "r1", key_display: "user:alpha" },
    { key_raw: "r2", key_display: "user:beta" },
    { key_raw: "r3", key_display: "user:gamma" },
  ];

  assert.equal(formatSelectedRedisKeyNamesForCopy(keys, new Set(["r3", "r1"])), "user:alpha\nuser:gamma");
});

test("isRedisSearchSelectionContextActive ignores unsubmitted key drafts and debouncing value scans", () => {
  assert.equal(
    isRedisSearchSelectionContextActive({
      searchMode: "key",
      effectivePattern: "*session*",
      submittedKeyPattern: "*",
      localKeySearchActive: false,
      valueQuery: "",
      searchPending: false,
      hasKeyMetadataFilter: false,
    }),
    false,
  );
  assert.equal(
    isRedisSearchSelectionContextActive({
      searchMode: "key",
      effectivePattern: "*session*",
      submittedKeyPattern: "*session*",
      localKeySearchActive: false,
      valueQuery: "",
      searchPending: false,
      hasKeyMetadataFilter: false,
    }),
    true,
  );
  assert.equal(
    isRedisSearchSelectionContextActive({
      searchMode: "all",
      effectivePattern: "*",
      submittedKeyPattern: "*",
      localKeySearchActive: false,
      valueQuery: "token",
      searchPending: true,
      hasKeyMetadataFilter: false,
    }),
    false,
  );
});
