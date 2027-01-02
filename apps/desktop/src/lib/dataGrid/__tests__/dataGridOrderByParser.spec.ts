import { describe, expect, it } from "vitest";
import { extendDataGridOrderBy, parseDataGridOrderByInput } from "@/lib/dataGrid/dataGridOrderByParser";

describe("parseDataGridOrderByInput", () => {
  const columns = ["ID", "Name", "name", "Status"];

  it("parses simple multi-column ORDER BY clauses across dialects", () => {
    expect(parseDataGridOrderByInput('"ID" DESC, "Status" ASC', columns, "oscar")).toEqual([
      { columnName: "ID", direction: "desc" },
      { columnName: "Status", direction: "asc" },
    ]);
    expect(parseDataGridOrderByInput("`ID` desc, `Status`", columns, "mysql")).toEqual([
      { columnName: "ID", direction: "desc" },
      { columnName: "Status", direction: "asc" },
    ]);
    expect(parseDataGridOrderByInput("n.ID DESC", columns, "neo4j")).toEqual([{ columnName: "ID", direction: "desc" }]);
    expect(parseDataGridOrderByInput("   ", columns, "mysql")).toEqual([]);
  });

  it("rejects ambiguous, unknown, or expression ORDER BY clauses so raw text stays intact", () => {
    expect(parseDataGridOrderByInput("name ASC", columns, "mysql")).toBeUndefined();
    expect(parseDataGridOrderByInput('"Name" ASC', columns, "oscar")).toEqual([{ columnName: "Name", direction: "asc" }]);
    expect(parseDataGridOrderByInput("LENGTH(Status) DESC", columns, "mysql")).toBeUndefined();
    expect(parseDataGridOrderByInput("ID DESC NULLS LAST", columns, "postgres")).toBeUndefined();
    expect(parseDataGridOrderByInput("ID DESC -- comment", columns, "mysql")).toBeUndefined();
  });
});

it("preserves the database sort chain and toggles the original priority without changing the draft", () => {
  const before = parseDataGridOrderByInput('"id" DESC, "A,B"', ["id", "A,B", "amount"], "postgres")!;
  const next = extendDataGridOrderBy(extendDataGridOrderBy(before, "amount"), "A,B");
  expect(next).toEqual([
    { columnName: "id", direction: "desc" },
    { columnName: "A,B", direction: "desc" },
    { columnName: "amount", direction: "asc" },
  ]);
  expect(before[1].direction).toBe("asc");
  expect(extendDataGridOrderBy(next, "id")[0].direction).toBe("asc");
});
