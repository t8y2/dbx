import { describe, expect, it } from "vitest";
import { countMatchingNamesForPattern, findFirstMatchingNameForPattern, isValidVirtualForeignKeyPattern, isVirtualForeignKeyPattern, matchVirtualForeignKeyPattern, resolveVirtualForeignKeyPatternTargets, suggestShardPatternFromTableName } from "@/lib/dataGrid/virtualForeignKeyPatterns";

describe("virtualForeignKeyPatterns", () => {
  it("recognizes and validates ShardingSphere inline expressions and wildcards", () => {
    expect(isVirtualForeignKeyPattern("t_order")).toBe(false);
    expect(isVirtualForeignKeyPattern("t_order_${0..15}")).toBe(true);
    expect(isVirtualForeignKeyPattern("t_order_$->{0..15}")).toBe(true);
    expect(isVirtualForeignKeyPattern("t_order_*")).toBe(true);

    expect(isValidVirtualForeignKeyPattern("t_order")).toBe(true);
    expect(isValidVirtualForeignKeyPattern("t_order_${0..15}")).toBe(true);
    expect(isValidVirtualForeignKeyPattern("t_order_$->{00..15}")).toBe(true);
    expect(isValidVirtualForeignKeyPattern("t_order_${2024,2025,2026}")).toBe(true);
    expect(isValidVirtualForeignKeyPattern("t_order_${2024..2025}_${01..12}")).toBe(true);
    expect(isValidVirtualForeignKeyPattern("t_order_*")).toBe(true);

    // Malformed / unsafe patterns must be rejected
    expect(isValidVirtualForeignKeyPattern("")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("*")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_${0..15")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_$->{0..15")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_0..15}")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_${}")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_${0,,1}")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_${0..5000}")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("t_order_${a..z}")).toBe(false);
    expect(isValidVirtualForeignKeyPattern("a*b*c*d*e*f")).toBe(false);
  });

  it("matches ranges, zero-padded ranges, Groovy arrow syntax, enums, multi-segment expressions, and wildcards", () => {
    expect(matchVirtualForeignKeyPattern("t_order_${0..15}", "t_order_0", true)).toEqual({ matched: true, captures: ["0"] });
    expect(matchVirtualForeignKeyPattern("t_order_${0..15}", "t_order_15", true)).toEqual({ matched: true, captures: ["15"] });
    expect(matchVirtualForeignKeyPattern("t_order_${0..15}", "t_order_16", true)).toBeNull();
    expect(matchVirtualForeignKeyPattern("t_order_${0..15}", "t_order_07", true)).toBeNull();

    expect(matchVirtualForeignKeyPattern("t_order_$->{00..15}", "t_order_07", true)).toEqual({ matched: true, captures: ["07"] });
    expect(matchVirtualForeignKeyPattern("t_order_$->{00..15}", "t_order_7", true)).toBeNull();

    expect(matchVirtualForeignKeyPattern("t_order_${us,eu,cn}", "T_ORDER_EU", false)).toEqual({ matched: true, captures: ["EU"] });
    expect(matchVirtualForeignKeyPattern("t_order_${us,eu,cn}", "T_ORDER_EU", true)).toBeNull();

    expect(matchVirtualForeignKeyPattern("t_order_${2024..2025}_${01..12}", "t_order_2025_03", true)).toEqual({
      matched: true,
      captures: ["2025", "03"],
    });
    expect(matchVirtualForeignKeyPattern("t_order_${2024..2025}_${01..12}", "t_order_2025_13", true)).toBeNull();

    expect(matchVirtualForeignKeyPattern("t_order_*", "t_order_shard_9", true)).toEqual({
      matched: true,
      captures: ["shard_9"],
    });
  });

  it("resolves binding tables by substituting captures and bounds unbound expansion", () => {
    // Literal target (sharded child -> single/broadcast parent)
    expect(resolveVirtualForeignKeyPatternTargets("t_user", ["7"])).toEqual(["t_user"]);

    // Co-sharded binding tables (1:1 shard capture binding)
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_${0..15}", ["7"])).toEqual(["t_order_item_7"]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_$->{00..15}", ["7"])).toEqual(["t_order_item_07"]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_${0..3}", ["7"])).toEqual([]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_*", ["2025_03"])).toEqual(["t_order_item_2025_03"]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_${2024..2025}_${01..12}", ["2025", "03"])).toEqual(["t_order_item_2025_03"]);

    // Enum capture binding honors case-insensitivity and canonicalizes target token
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_${us,eu}", ["EU"], { caseSensitive: false })).toEqual(["t_order_item_eu"]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_item_${us,eu}", ["EU"], { caseSensitive: true })).toEqual([]);

    // Small finite unbound target expands cleanly; large or wildcard targets never leak raw patterns
    expect(resolveVirtualForeignKeyPatternTargets("t_order_${0..3}", [])).toEqual(["t_order_0", "t_order_1", "t_order_2", "t_order_3"]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_${0..63}", [])).toEqual([]);
    expect(resolveVirtualForeignKeyPatternTargets("t_order_*", [])).toEqual([]);
  });

  it("suggests ShardingSphere shard patterns and counts/finds matching sibling tables", () => {
    const shards16 = Array.from({ length: 16 }, (_, idx) => `t_order_${idx}`);
    expect(suggestShardPatternFromTableName("t_order_3", [...shards16, "t_user"])).toEqual({
      pattern: "t_order_${0..15}",
      matchedCount: 16,
    });

    const paddedShards = ["t_order_00", "t_order_01", "t_order_02", "t_order_03"];
    expect(suggestShardPatternFromTableName("t_order_02", paddedShards)).toEqual({
      pattern: "t_order_${00..03}",
      matchedCount: 4,
    });

    const nonContiguous = ["orders_202412", "orders_202501", "orders_202502"];
    expect(suggestShardPatternFromTableName("orders_202501", nonContiguous)).toEqual({
      pattern: "orders_${202412,202501,202502}",
      matchedCount: 3,
    });

    expect(suggestShardPatternFromTableName("t_user", ["t_user", "t_order_0"])).toBeNull();
    expect(suggestShardPatternFromTableName("t_order_0", ["t_order_0", "t_user"])).toBeNull();

    expect(countMatchingNamesForPattern("t_order_${0..15}", [...shards16, "t_user"], true)).toBe(16);
    expect(findFirstMatchingNameForPattern("t_order_${0..15}", ["t_user", "t_order_4", "t_order_0"], true)).toBe("t_order_4");
  });
});
