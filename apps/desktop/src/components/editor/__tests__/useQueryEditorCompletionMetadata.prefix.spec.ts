import { expect, it } from "vitest";
import { shallowRef } from "vue";
import { useQueryEditorCompletionMetadata } from "../useQueryEditorCompletionMetadata";
it("does not treat a limited response as all matches for a longer prefix", () => {
  const metadata = useQueryEditorCompletionMetadata({ props: { databaseType: "postgres", database: "db", schema: "public" }, view: shallowRef(null), connectionStore: {}, sqlBehaviorDialect: () => "postgres" } as Parameters<typeof useQueryEditorCompletionMetadata>[0]);
  const table = { name: "users" };
  const key = metadata.completionPrefixCacheKey(table, undefined, "ab");
  metadata.cachePrefixColumns(key, [{ name: "ab1" }]);
  expect(metadata.lookupCachedPrefixColumns(table, undefined, "AB")).toEqual([{ name: "ab1" }]);
  expect(metadata.lookupCachedPrefixColumns(table, undefined, "abc")).toBeUndefined();
  for (let i = 0; i < 50; i++) metadata.cachePrefixColumns(key + i, [{ name: "ab" + i }]);
  expect(metadata.lookupCachedPrefixColumns(table, undefined, "ab")).toBeUndefined();
  metadata.disposeCompletionAnalysis();
});
