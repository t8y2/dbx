import { describe, expect, it } from "vitest";
import { supportsSidebarObjectNameFilter, tableNameFilterNodeKind } from "../../sidebar/sidebarObjectNameFilter";

describe("supportsSidebarObjectNameFilter", () => {
  it("allows only supported object groups", () => {
    const supportedTypes = ["group-tables", "group-views", "group-materialized-views", "group-procedures", "group-functions", "group-function-kinds"] as const;
    expect(supportedTypes.every((type) => supportsSidebarObjectNameFilter({ type, parentType: undefined }))).toBe(true);
    expect(supportsSidebarObjectNameFilter({ type: "group-indexes", parentType: undefined })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-triggers", parentType: undefined })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-events", parentType: undefined })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-functions", parentType: "package" })).toBe(false);
  });

  it("offers one filter for all SQL Server functions and keeps its saved scope", () => {
    expect(supportsSidebarObjectNameFilter({ type: "group-table-valued-functions" })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-scalar-functions" })).toBe(false);
    for (const nodeKind of ["group-function-kinds", "group-table-valued-functions", "group-scalar-functions"]) {
      expect(tableNameFilterNodeKind(nodeKind)).toBe("group-functions");
    }
    expect(tableNameFilterNodeKind("group-procedures")).toBe("group-procedures");
    expect(tableNameFilterNodeKind(undefined)).toBeUndefined();
  });
});
