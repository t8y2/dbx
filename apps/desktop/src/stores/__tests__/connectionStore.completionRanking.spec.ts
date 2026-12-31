import { describe, expect, it, vi } from "vitest";
import { shallowRef } from "vue";
import { createSqlCompletion } from "@/stores/connection/sqlCompletion";
import type { TreeNode } from "@/types/database";

function table(name: string, overrides: Partial<TreeNode> = {}): TreeNode {
  return { id: name, label: name, type: "table", connectionId: "c", database: "db", schema: "app", ...overrides };
}

function completion(nodes: TreeNode[]) {
  return createSqlCompletion({
    getConfig: () => ({ id: "c", db_type: "oracle", host: "localhost", port: 1521, name: "db", username: "app", password: "" }),
    treeNodes: shallowRef(nodes),
    connectedIds: shallowRef(new Set<string>()),
    invalidateMetadataCaches: vi.fn(),
    ensureConnected: vi.fn(),
    findConnectionNode: vi.fn(),
    setDatabaseCompatibilityModesFromDatabases: vi.fn(),
    isSchemaAwareDatabase: () => true,
    metadataQuerySchema: vi.fn(),
  });
}

describe("local table completion ranking", () => {
  it("keeps camel-case initials ahead of loose matches before cutting off the editor's first 200 tables", () => {
    const weak = Array.from({ length: 201 }, (_, i) => table("aaxuxp" + i));
    const { lookupLocalCompletionTables } = completion([...weak, table("accountUserProfile")]);
    const matches = lookupLocalCompletionTables("c", "db", " AuP ");
    expect(matches).toHaveLength(200);
    expect(matches[0].name).toBe("accountUserProfile");
  });

  it("keeps exact and prefix matches first, including with segment and comment matches", () => {
    const { lookupLocalCompletionTables: lookup } = completion([table("aaxuxp"), table("AupIndex"), table("AUP"), table("tx", { comment: "accountUserProfile" }), table("auto_use_plan"), table("rent", { comment: "总租金" })]);
    expect(lookup("c", "db", "aup").map((t) => t.name)).toEqual(["AUP", "AupIndex", "auto_use_plan", "tx", "aaxuxp"]);
    expect(lookup("c", "db", "zzj").map((t) => t.name)).toEqual(["rent"]);
    expect(lookup("c", "db", "nomatch")).toEqual([]);
    expect(lookup("c", "db", "", 0)).toEqual([]);
  });

  it("handles mixed separators, digit boundaries and empty segments", () => {
    const { lookupLocalCompletionTables: lookup } = completion([table("--api2User__Profile-"), table("aaxuxp"), table("---")]);
    expect(lookup("c", "db", "aup", 1)[0].name).toBe("--api2User__Profile-");
    expect(lookup("c", "db", "user").map((t) => t.name)).toEqual(["--api2User__Profile-"]);
  });

  it("merges indexed and tree metadata without losing the last unique result or leaking other scopes", () => {
    const { lookupLocalCompletionTables: lookup, indexCompletionTables } = completion([table("orders", { type: "materialized_view", comment: "current" }), table("users"), table("orders", { schema: "other" }), table("abc", { catalog: "external" })]);
    indexCompletionTables("c", "db", "app", [{ name: "orders", type: "view" }]);
    expect(lookup("c", "db", "", 2, "APP")).toMatchObject([{ name: "orders", type: "materialized_view", comment: "current" }, { name: "users" }]);
    expect(lookup("c", "db", "orders").map((t) => t.schema)).toEqual(["app", "other"]);
    expect(lookup("c", "db", "", 2, "app", "external").map((t) => t.name)).toEqual(["abc"]);
  });
});

it("keeps Oracle owners differing only in case in unqualified table candidates", () => {
  const { lookupLocalCompletionTables: lookup } = completion([table("CUSTOMER_INFO", { schema: "aa" }), table("CUSTOMER_INFO", { schema: "AA" }), table("CUSTOMER_INFO", { schema: "AA" })]);
  expect(lookup("c", "db", "customer").map((item) => item.schema)).toEqual(["aa", "AA"]);
  expect(lookup("c", "db", "customer", 1, "AA").map((item) => item.schema)).toEqual(["AA"]);
  expect(lookup("c", "db", "customer", 1, "aa").map((item) => item.schema)).toEqual(["aa"]);
  expect(lookup("c", "db", "customer", 200, "Aa")).toHaveLength(1);
});

it.each([
  ["AA", "aa"],
  ["aa", "AA"],
])("selects owner %s before truncating a local Oracle page containing %s", (owner, other) => {
  const { lookupLocalCompletionTables: lookup, indexCompletionTables } = completion([table("CUSTOMER_VIEW", { schema: owner })]);
  indexCompletionTables("c", "db", other, [
    { name: "CUSTOMER_INFO", type: "table" },
    { name: "CUSTOMER_VIEW", type: "table" },
  ]);
  indexCompletionTables("c", "db", owner, [{ name: "CUSTOMER_INFO", type: "table" }]);

  expect(lookup("c", "db", "customer_info", 1, owner)).toMatchObject([{ name: "CUSTOMER_INFO", schema: owner }]);
  expect(lookup("c", "db", "customer_view", 1, owner)).toMatchObject([{ name: "CUSTOMER_VIEW", schema: owner }]);
  expect(lookup("c", "db", "customer_view", 1, other)).toMatchObject([{ name: "CUSTOMER_VIEW", schema: other }]);
});
