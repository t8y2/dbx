import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ColumnInfo, QueryResult, ForeignKeyInfo } from "@/types/database";
import * as api from "@/lib/backend/api";
import { foreignKeyPickerChoices, pickerReference, loadForeignKeyChoices, type ForeignKeyLookup } from "@/lib/dataGrid/foreignKeyPicker";
vi.mock("@/lib/backend/api", () => ({ buildDataGridContextFilterCondition: vi.fn(), buildTableSelectSql: vi.fn(), executeQuery: vi.fn(), cancelQuery: vi.fn(), releaseLargeValue: vi.fn() }));
const lookup: ForeignKeyLookup = { connectionId: "c1", database: "shop", databaseType: "postgres", schema: "test", tableName: "order", columnName: "id", editing: { rowId: 3, col: 1 } };
const columns = [
  { name: "id", data_type: "BIGINT" },
  { name: "name", data_type: "VARCHAR" },
  { name: "org", data_type: "int" },
] as ColumnInfo[];
function response(rows: QueryResult["rows"]): QueryResult {
  return { columns: ["id", "name"], rows, execution_time_ms: 1, affected_rows: 0, has_more: false };
}
describe("select foreign keys safely", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.buildDataGridContextFilterCondition).mockResolvedValue("predicate");
    vi.mocked(api.buildTableSelectSql).mockResolvedValue("SELECT ...");
    vi.mocked(api.executeQuery).mockResolvedValue(response([[3, "Apples"]]));
    vi.mocked(api.cancelQuery).mockResolvedValue(true);
    vi.mocked(api.releaseLargeValue).mockResolvedValue(true);
  });
  it("only offers unambiguous, single-column references", () => {
    const fk: ForeignKeyInfo = { column: "owner", ref_table: "account", ref_column: "id", name: "fk1" };
    expect(pickerReference([fk], "owner")).toBe(fk);
    expect(pickerReference([fk, { ...fk, column: "region" }], "owner")).toBeUndefined();
    expect(pickerReference([fk, { ...fk, name: "fk2" }], "owner")).toBeUndefined();
    expect(pickerReference([fk], "unknown")).toBeUndefined();
  });
  it("keeps duplicate labels and raw IDs, omitting truncated or unsafe keys", () => {
    const data = response([
      [0, "same"],
      ["9007199254740993", "same"],
      [null, "none"],
      [123, "partial"],
      [Number.MAX_SAFE_INTEGER + 1, "bad"],
      ["shown", "label"],
    ]);
    data.large_value_cells = [{ row_index: 3, column_index: 0, original_bytes: 99 }];
    data.raw_key_cells = [{ row_index: 5, column_index: 0, value: "0012" }];
    expect(foreignKeyPickerChoices(data, "id", "name")).toEqual([
      { key: 0, label: "same" },
      { key: "9007199254740993", label: "same" },
      { key: "0012", label: "label" },
    ]);
  });
  it("applies filters, parameterizes through the dialect builder and bounds every request", async () => {
    const term = "O'Neil";
    const config = { ...lookup, filter: { column: "org", mode: "equals" as const, value: "17" } };
    const page = await loadForeignKeyChoices(config, columns, "name", term, 1, new AbortController().signal);
    expect(page?.items).toEqual([{ key: 3, label: "Apples" }]);
    expect(api.buildDataGridContextFilterCondition).toHaveBeenCalledWith(expect.objectContaining({ mode: "ilike", columnName: "name", value: term }));
    expect(api.buildDataGridContextFilterCondition).toHaveBeenCalledWith(expect.objectContaining({ mode: "equals", columnName: "org", value: "17" }));
    const sql = vi.mocked(api.buildTableSelectSql).mock.calls[0]![0];
    expect(sql).toMatchObject({ columns: ["id", "name"], projectColumns: true, limit: 26, offset: 25, schema: "test", tableName: "order", database: "shop" });
    expect(sql.whereInput).not.toContain(term);
    expect(sql.whereInput).toMatch(/predicate.*AND.*predicate/i);
    expect(api.executeQuery).toHaveBeenCalledWith("c1", "shop", "SELECT ...", "test", expect.stringMatching(/^foreign-key-picker-/), expect.objectContaining({ maxRows: 26 }));
  });
  it("keeps LIKE on a MySQL connection", async () => {
    await loadForeignKeyChoices({ ...lookup, databaseType: "mysql" }, columns, "name", "sam", 0, new AbortController().signal);
    expect(api.buildDataGridContextFilterCondition).toHaveBeenCalledWith(expect.objectContaining({ mode: "like", columnName: "name" }));
  });
  it("avoids stale and unsupported searches and releases preview refs", async () => {
    await loadForeignKeyChoices(lookup, columns, "name", "label", 0, AbortSignal.abort());
    await loadForeignKeyChoices(lookup, columns, "id", "not-a-number", 0, new AbortController().signal);
    expect(api.executeQuery).not.toHaveBeenCalled();
    const data = response(Array.from({ length: 26 }, (_, n) => [n, "A"]));
    data.large_value_refs = ["preview"];
    vi.mocked(api.executeQuery).mockResolvedValueOnce(data);
    const result = await loadForeignKeyChoices(lookup, columns, "name", "", 0, new AbortController().signal);
    expect(result?.hasMore).toBe(true);
    expect(result?.items).toHaveLength(25);
    expect(api.releaseLargeValue).toHaveBeenCalledWith(expect.objectContaining({ valueRef: "preview" }));
  });
  it("uses exact UUID predicates and never applies LIKE to UUIDs", async () => {
    const uuid = "d8ab12be-3b10-4a65-a88a-332a703a578b";
    const metadata = [{ ...columns[0]!, data_type: "uuid" }, columns[1]!];
    await loadForeignKeyChoices(lookup, metadata, "name", uuid, 0, new AbortController().signal);
    expect(api.buildDataGridContextFilterCondition).toHaveBeenCalledWith(expect.objectContaining({ mode: "equals", columnName: "id", value: uuid }));
    expect(api.buildDataGridContextFilterCondition).toHaveBeenCalledWith(expect.objectContaining({ mode: "ilike", columnName: "name", value: uuid }));
  });
  it("cancels only the superseded query, discarding rows returned by a slow driver", async () => {
    const controller = new AbortController();
    vi.mocked(api.executeQuery).mockImplementationOnce(async () => {
      controller.abort();
      return response([[3, "old"]]);
    });
    const result = await loadForeignKeyChoices(lookup, columns, "name", "", 0, controller.signal);
    expect(result.items).toEqual([]);
    expect(api.cancelQuery).toHaveBeenCalledWith(vi.mocked(api.executeQuery).mock.calls[0]![4]);
  });
  it("never broadens a configured filter when its column is missing", async () => {
    await loadForeignKeyChoices({ ...lookup, filter: { column: "missing", mode: "is-null" } }, columns, "name", "", 0, new AbortController().signal);
    expect(api.executeQuery).not.toHaveBeenCalled();
  });
});
