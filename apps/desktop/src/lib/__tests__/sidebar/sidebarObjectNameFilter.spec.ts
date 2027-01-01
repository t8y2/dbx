import { describe, expect, it } from "vitest";
import type { TableNameFilter } from "@/types/database";
import { parseSidebarObjectNameFilterScopeKey, replaceSidebarFilterGroups, sidebarFilterGroups, supportsSidebarObjectNameFilter } from "../../sidebar/sidebarObjectNameFilter";

describe("supportsSidebarObjectNameFilter", () => {
  it("allows only supported object groups", () => {
    const supportedTypes = ["group-tables", "group-views", "group-materialized-views", "group-procedures", "group-functions"] as const;
    expect(supportedTypes.every((type) => supportsSidebarObjectNameFilter({ type, parentType: undefined }))).toBe(true);
    expect(supportsSidebarObjectNameFilter({ type: "group-indexes", parentType: undefined })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-triggers", parentType: undefined })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-events", parentType: undefined })).toBe(false);
    expect(supportsSidebarObjectNameFilter({ type: "group-functions", parentType: "package" })).toBe(false);
  });
});

it("keeps named rules separate from the applied filter and only replaces the current scope", () => {
  const scope = "dev::data:public:group-tables";
  const other = "dev::data:public:group-views";
  const filter = { includePatterns: ["order%"], excludePatterns: ["%tmp"] };
  const filters: Record<string, TableNameFilter> = { [scope]: filter };
  const group = { name: "daily:order/%", ...filter };
  const otherGroup = { name: "billing", includePatterns: ["bill%"], excludePatterns: [] };
  replaceSidebarFilterGroups(filters, scope, [group, otherGroup]);
  replaceSidebarFilterGroups(filters, other, [otherGroup]);
  expect(sidebarFilterGroups(filters, scope)).toEqual([group, otherGroup]);
  expect(Object.keys(filters).filter(parseSidebarObjectNameFilterScopeKey)).toEqual([scope]);
  replaceSidebarFilterGroups(filters, scope, [{ ...group, name: "new" }]);
  expect(sidebarFilterGroups(filters, scope)).toEqual([{ ...group, name: "new" }]);
  replaceSidebarFilterGroups(filters, scope, []);
  expect(sidebarFilterGroups(filters, scope)).toEqual([]);
  expect(sidebarFilterGroups(filters, other)).toEqual([otherGroup]);
  expect(filters[scope]).toEqual(filter);
});
