import { describe, expect, it } from "vitest";
import { findColumnIndexByName, findColumnMetadata } from "@/lib/dataGrid/columnNameMatch";
import type { ColumnInfo } from "@/types/database";

function column(name: string, extra: string | null = null): ColumnInfo {
  return { name, data_type: "integer", is_nullable: true, column_default: null, is_primary_key: false, extra };
}

describe("columnNameMatch", () => {
  it("prefers the exact case-sensitive metadata name", () => {
    const columns = [column("ID", "generated always as identity"), column("id")];
    expect(findColumnMetadata(columns, "ID")?.extra).toBe("generated always as identity");
    expect(findColumnMetadata(columns, "id")?.extra).toBeNull();
  });

  it("falls back to a case-insensitive match only when it is unique", () => {
    expect(findColumnMetadata([column("FirstName")], "firstname")?.name).toBe("FirstName");
    expect(findColumnMetadata([column("ID", "generated always as identity"), column("id")], "iD")).toBeUndefined();
  });

  it("returns undefined without columns", () => {
    expect(findColumnMetadata(undefined, "ID")).toBeUndefined();
  });

  it("resolves grid column indexes with the same exact-first rule", () => {
    const names = ["ID", "id", "payload"];
    expect(findColumnIndexByName(names, "id")).toBe(1);
    expect(findColumnIndexByName(names, "payload")).toBe(2);
    expect(findColumnIndexByName(names, "iD")).toBeUndefined();
    expect(findColumnIndexByName(names, "PAYLOAD")).toBe(2);
    expect(findColumnIndexByName([undefined, "last"], "last")).toBe(1);
  });
});
