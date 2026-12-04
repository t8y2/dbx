import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDataGridColumnColors, removeDataGridColumnColors, saveDataGridColumnColors } from "@/lib/dataGrid/dataGridColumnLayoutStorage";

const STORAGE_KEY = "dbx-data-grid-column-colors:scope-1";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  return data;
}

describe("data grid column color storage", () => {
  let data: Map<string, string>;
  beforeEach(() => {
    data = installLocalStorage();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("returns an empty map when nothing is stored", () => {
    expect(loadDataGridColumnColors("scope-1")).toEqual({});
  });

  it("round-trips palette and custom colors per scope", () => {
    saveDataGridColumnColors("scope-1", { id: { kind: "palette", id: "red" }, name: { kind: "custom", hex: "#123456" } });
    saveDataGridColumnColors("scope-2", { id: { kind: "palette", id: "blue" } });

    expect(loadDataGridColumnColors("scope-1")).toEqual({ id: { kind: "palette", id: "red" }, name: { kind: "custom", hex: "#123456" } });
    expect(loadDataGridColumnColors("scope-2")).toEqual({ id: { kind: "palette", id: "blue" } });
  });

  it("removes the entry when saving an empty map", () => {
    saveDataGridColumnColors("scope-1", { id: { kind: "palette", id: "red" } });
    expect(data.has(STORAGE_KEY)).toBe(true);
    saveDataGridColumnColors("scope-1", {});
    expect(data.has(STORAGE_KEY)).toBe(false);
  });

  it("removes a stored scope without touching others", () => {
    saveDataGridColumnColors("scope-1", { id: { kind: "palette", id: "red" } });
    saveDataGridColumnColors("scope-2", { id: { kind: "palette", id: "blue" } });
    removeDataGridColumnColors("scope-1");
    expect(loadDataGridColumnColors("scope-1")).toEqual({});
    expect(loadDataGridColumnColors("scope-2")).toEqual({ id: { kind: "palette", id: "blue" } });
  });

  it("drops malformed entries and ignores unknown payload versions", () => {
    data.set(STORAGE_KEY, JSON.stringify({ version: 1, colors: { id: { kind: "palette", id: "magenta" }, name: "green", note: { kind: "custom", hex: "nope" } } }));
    expect(loadDataGridColumnColors("scope-1")).toEqual({ name: { kind: "palette", id: "green" } });

    data.set(STORAGE_KEY, JSON.stringify({ version: 99, colors: { id: { kind: "palette", id: "red" } } }));
    expect(loadDataGridColumnColors("scope-1")).toEqual({});
  });

  it("recovers from unparsable storage", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    data.set(STORAGE_KEY, "{not json");
    expect(loadDataGridColumnColors("scope-1")).toEqual({});
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
