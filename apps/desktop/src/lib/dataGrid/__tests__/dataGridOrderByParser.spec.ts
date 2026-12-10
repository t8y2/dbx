import { describe, expect, it } from "vitest";
import { parseDataGridOrderByInput } from "@/lib/dataGrid/dataGridOrderByParser";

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
