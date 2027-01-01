import { describe, expect, it, vi } from "vitest";
import { ref, shallowRef } from "vue";
import { useColumnConditionPanel } from "../useColumnConditionPanel";
import type { DataGridCachedServerColumnFilter } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";

function fixture() {
  const scope = ref("first");
  const local = ref<Record<number, Set<string>>>({ 0: new Set(["a", "b"]) });
  const server = shallowRef<Record<number, DataGridCachedServerColumnFilter>>({ 1: { condition: "x = 1", keys: ["1"], labels: ["1"] } });
  const where = ref("(a = 0 OR b = 1) AND (x = 1)");
  const run = vi.fn();
  const panel = useColumnConditionPanel({ scope, local, server, where, run });
  return { scope, local, server, where, run, panel };
}
describe("column conditions panel", () => {
  it("pauses and restores local keys without a database round trip", () => {
    const { local, panel, where, run } = fixture();
    panel.toggle(0, "local");
    expect(local.value[0]).toBeUndefined();
    expect(panel.paused.value).toMatchObject([{ columnIndex: 0, mode: "local" }]);
    panel.toggle(0, "local");
    expect([...local.value[0]]).toEqual(["a", "b"]);
    expect(where.value).toContain("x = 1");
    expect(run).not.toHaveBeenCalled();
  });
  it("only removes the chosen server predicate and preserves grouped handwritten SQL", () => {
    const { server, where, panel, run, local } = fixture();
    local.value[1] = new Set(["q"]);
    panel.toggle(1, "server");
    expect(server.value[1]).toBeUndefined();
    expect(where.value).not.toContain("x = 1");
    expect(local.value[1].has("q")).toBe(true);
    panel.toggle(1, "server");
    expect(where.value).toBe("(a = 0 OR b = 1) AND (x = 1)");
    expect(structuredClone(server.value)[1].labels).toEqual(["1"]);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("discards paused values on new selections or when scope changes", () => {
    const { panel, scope, local } = fixture();
    panel.toggle(0, "local");
    local.value = { 0: new Set(["new"]) };
    expect(panel.paused.value).toHaveLength(0);
    panel.toggle(0, "local");
    panel.toggle(1, "server");
    panel.reset(1);
    expect(panel.paused.value.map((row) => row.columnIndex)).toEqual([0]);
    scope.value = "second";
    expect(panel.paused.value).toHaveLength(0);
    panel.toggle(0, "local");
    expect(local.value[0]).toBeUndefined();
  });
  it("does not resurrect a deleted pause or alter a manually replaced predicate", () => {
    const { panel, where, run } = fixture();
    panel.toggle(0, "local");
    panel.remove(0, "local");
    expect(panel.paused.value).toHaveLength(0);
    where.value = "x = 11";
    panel.toggle(1, "server");
    expect(where.value).toBe("x = 11");
    expect(run).not.toHaveBeenCalled();
  });
});

import { matchingColumnConditions, withoutColumnConditions, withColumnConditions } from "../useColumnConditionPanel";
it("round-trips nested manual and generated predicates without importing generated rows twice", () => {
  const filters = { 1: { condition: "id = 1", keys: ["1"], labels: ["1"] }, 2: { condition: "city IN ('A AND B', 'C')", keys: ["A", "B"], labels: ["A", "B"] } };
  const input = "a = 5 OR b BETWEEN 1 AND 3";
  const all = withColumnConditions(input, filters);
  expect(withoutColumnConditions(all, filters)).toBe(input);
  expect(matchingColumnConditions(all, filters)).toEqual(filters);
  expect(matchingColumnConditions(all.replace("id = 1", "id = 11"), filters)).toEqual({ 2: filters[2] });
  expect(matchingColumnConditions("id = 1 OR z = 2", filters)).toEqual({});
});
it("removes one generated copy, keeps equal manual predicates and preserves sibling keys in the cache", () => {
  const { server, where, panel } = fixture();
  server.value = { ...server.value, 2: { condition: "region = 'East'", keys: ["east"], labels: ["East"] } };
  where.value = withColumnConditions("x = 1", server.value);
  panel.toggle(1, "server");
  expect(where.value).toBe("(x = 1) AND (region = 'East')");
  panel.toggle(1, "server");
  const restored = structuredClone(server.value);
  expect(restored[2].keys).toEqual(["east"]);
  expect(withoutColumnConditions(where.value, restored)).toBe("x = 1");
  panel.remove(2, "server");
  expect(where.value).toBe("(x = 1) AND (x = 1)");
});

it("keeps an identical handwritten condition when restoring a paused filter", () => {
  const { panel, where, server, run } = fixture();
  panel.toggle(1, "server");
  where.value = "x = 1";
  panel.toggle(1, "server");
  expect(where.value).toBe("x = 1");
  expect(server.value[1]).toBeUndefined();
  expect(run).toHaveBeenCalledTimes(1);
});
