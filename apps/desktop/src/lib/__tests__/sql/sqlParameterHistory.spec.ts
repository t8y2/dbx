import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSqlParameterHistory, loadSqlParameterHistory, MAX_SQL_PARAMETER_HISTORY, rememberSqlParameterValue, rememberSqlParameterValues, loadSqlParameterHistories } from "@/lib/sql/sqlParameterHistory";

const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});

describe("sqlParameterHistory", () => {
  /** #14894: the dialog needs one action that drops every remembered value. */
  it("clears history for every parameter name", () => {
    rememberSqlParameterValue("start_date", { kind: "string", value: "2026-01-01" });
    rememberSqlParameterValue("user_id", { kind: "number", value: "7" });
    expect(loadSqlParameterHistory("start_date")).toHaveLength(1);

    clearSqlParameterHistory();

    expect(loadSqlParameterHistory("start_date")).toEqual([]);
    expect(loadSqlParameterHistory("user_id")).toEqual([]);
  });

  it("stores recent values by parameter name", () => {
    rememberSqlParameterValue("start_date", { kind: "string", value: "2026-01-01" });
    rememberSqlParameterValue("start_date", { kind: "string", value: "2026-01-02" });

    expect(loadSqlParameterHistory("start_date")).toEqual([
      { kind: "string", value: "2026-01-02" },
      { kind: "string", value: "2026-01-01" },
    ]);
  });

  it("deduplicates by type and value and moves the latest value to the front", () => {
    rememberSqlParameterValue("min_id", { kind: "number", value: "1" });
    rememberSqlParameterValue("min_id", { kind: "number", value: "2" });
    rememberSqlParameterValue("min_id", { kind: "number", value: "1" });

    expect(loadSqlParameterHistory("min_id")).toEqual([
      { kind: "number", value: "1" },
      { kind: "number", value: "2" },
    ]);
  });

  it("matches parameter names case-insensitively and limits history size", () => {
    for (let i = 0; i < MAX_SQL_PARAMETER_HISTORY + 2; i += 1) {
      rememberSqlParameterValue("UserId", { kind: "number", value: String(i) });
    }

    const history = loadSqlParameterHistory("userId");
    expect(history).toHaveLength(MAX_SQL_PARAMETER_HISTORY);
    expect(history[0]).toEqual({ kind: "number", value: String(MAX_SQL_PARAMETER_HISTORY + 1) });
    expect(history.at(-1)).toEqual({ kind: "number", value: "2" });
  });
});

it("批量读写历史各只访问一次存储，保留大小写键及空值历史", () => {
  rememberSqlParameterValue("end", { kind: "number", value: "8" });
  const get = vi.spyOn(localStorage, "getItem");
  const set = vi.spyOn(localStorage, "setItem");
  const values = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["Name" + i, { kind: "number" as const, value: String(i) }]));
  const result = rememberSqlParameterValues({ ...values, END: { kind: "string", value: "" } });
  expect(set).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(1);
  get.mockClear();
  const histories = loadSqlParameterHistories(["name0", "NAME79", "end", "missing"]);
  expect(get).toHaveBeenCalledTimes(1);
  expect(histories).toEqual({ name0: [values.Name0], NAME79: [values.Name79], end: [{ kind: "number", value: "8" }], missing: [] });
  expect(result.END).toEqual(histories.end);
});
