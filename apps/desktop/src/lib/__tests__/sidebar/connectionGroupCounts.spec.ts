import { describe, expect, it } from "vitest";
import { connectionGroupConnectionCounts, connectionGroupCountLabel, connectionGroupDisconnectTargets } from "@/lib/sidebar/connectionGroupCounts";

describe("connection group counts", () => {
  it("reports 0/0 for an empty group", () => {
    expect(connectionGroupConnectionCounts([], new Set(["conn-1"]))).toEqual({ connected: 0, total: 0 });
    expect(connectionGroupCountLabel({ connected: 0, total: 0 })).toBe("0/0");
  });

  it("reports the connected subset for a partially connected group", () => {
    const counts = connectionGroupConnectionCounts(["conn-1", "conn-2", "conn-3"], new Set(["conn-2"]));

    expect(counts).toEqual({ connected: 1, total: 3 });
    expect(connectionGroupCountLabel(counts)).toBe("1/3");
  });

  it("reports 0/total when every connection is disconnected", () => {
    expect(connectionGroupConnectionCounts(["conn-1", "conn-2"], new Set())).toEqual({ connected: 0, total: 2 });
  });

  it("reports total/total when every connection is connected", () => {
    expect(connectionGroupConnectionCounts(["conn-1", "conn-2"], new Set(["conn-1", "conn-2"]))).toEqual({ connected: 2, total: 2 });
  });

  it("counts a connection only once when the same id appears twice", () => {
    expect(connectionGroupConnectionCounts(["conn-1", "conn-2", "conn-1"], new Set(["conn-1"]))).toEqual({ connected: 1, total: 2 });
  });

  it("returns only connected ids as disconnect targets, preserving order", () => {
    expect(connectionGroupDisconnectTargets(["conn-1", "conn-2", "conn-3"], new Set(["conn-3", "conn-1"]))).toEqual(["conn-1", "conn-3"]);
    expect(connectionGroupDisconnectTargets(["conn-1", "conn-2"], new Set())).toEqual([]);
  });
});
