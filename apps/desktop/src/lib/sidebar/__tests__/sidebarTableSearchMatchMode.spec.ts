import { describe, expect, it } from "vitest";
import { filterLocallySearchedTables, narrowRemotelySearchedTables } from "@/lib/sidebar/sidebarSearchTree";
import type { TreeNode } from "@/types/database";

function tableNode(name: string, extra: Partial<TreeNode> = {}): TreeNode {
  return {
    id: `conn:shop:${name}`,
    label: name,
    type: "table",
    connectionId: "conn",
    database: "shop",
    ...extra,
  };
}

function databaseNode(children: TreeNode[], extra: Partial<TreeNode> = {}): TreeNode {
  return {
    id: "conn:shop",
    label: "shop",
    type: "database",
    connectionId: "conn",
    database: "shop",
    isExpanded: true,
    children,
    ...extra,
  };
}

describe("database table search match modes (#16496)", () => {
  it("supports contiguous contains matching in local loaded children and excludes scattered fuzzy matches", () => {
    const db = databaseNode([tableNode("t_101"), tableNode("t_1001"), tableNode("order_101_bak"), tableNode("del_order"), tableNode("system_exception_log"), tableNode("biz_note", { comment: "历史批次101归档" })]);

    const fuzzy = filterLocallySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "101" },
      indexedResults: {},
    });
    expect(fuzzy[0]?.children?.map((node) => node.label)).toEqual(["t_101", "t_1001", "order_101_bak", "biz_note"]);

    const contains = filterLocallySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "101" },
      indexedResults: {},
      matchMode: "contains",
    });
    expect(contains[0]?.children?.map((node) => node.label)).toEqual(["t_101", "order_101_bak", "biz_note"]);

    // Separator-blind, abbreviation, and word-prefix concatenation tiers are disabled in contains mode.
    expect(filterLocallySearchedTables([db], { enabled: true, queries: { "conn:shop": "delo" }, indexedResults: {}, matchMode: "contains" })[0]?.children).toEqual([]);
    expect(filterLocallySearchedTables([db], { enabled: true, queries: { "conn:shop": "sel" }, indexedResults: {}, matchMode: "contains" })[0]?.children).toEqual([]);
    expect(filterLocallySearchedTables([db], { enabled: true, queries: { "conn:shop": "exclog" }, indexedResults: {}, matchMode: "contains" })[0]?.children).toEqual([]);

    // Existing fuzzy behavior remains unchanged when matchMode is fuzzy.
    expect(filterLocallySearchedTables([db], { enabled: true, queries: { "conn:shop": "delo" }, indexedResults: {}, matchMode: "fuzzy" })[0]?.children?.map((node) => node.label)).toEqual(["del_order"]);
    expect(filterLocallySearchedTables([db], { enabled: true, queries: { "conn:shop": "exclog" }, indexedResults: {}, matchMode: "fuzzy" })[0]?.children?.map((node) => node.label)).toEqual(["system_exception_log"]);
  });

  it("applies contains and exact match modes to locally indexed TableInfo entries, comments, and schema qualifiers", () => {
    const db = databaseNode([]);
    const indexed = [
      { name: "t_101", table_type: "TABLE", schema: "public" },
      { name: "t_1001", table_type: "TABLE", schema: "public" },
      { name: "t_101", table_type: "TABLE", schema: "audit" },
      { name: "orders_101", table_type: "TABLE", schema: "public" },
      { name: "notes", table_type: "TABLE", schema: "public", comment: "t_101" },
    ];

    const contains = filterLocallySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "public.101" },
      indexedResults: { "conn:shop": indexed },
      matchMode: "contains",
    });
    expect(contains[0]?.children?.map((node) => [node.schema, node.label])).toEqual([
      ["public", "notes"],
      ["public", "orders_101"],
      ["public", "t_101"],
    ]);

    const exact = filterLocallySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "public.t_101" },
      indexedResults: { "conn:shop": indexed },
      matchMode: "exact",
    });
    expect(exact[0]?.children?.map((node) => [node.schema, node.label])).toEqual([["public", "t_101"]]);

    // Slash-delimited regex still works in contains mode, while exact stays literal.
    const regexInContains = filterLocallySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "/^t_101$/" },
      indexedResults: {
        "conn:shop": [
          { name: "t_101", table_type: "TABLE" },
          { name: "t_1001", table_type: "TABLE" },
        ],
      },
      matchMode: "contains",
    });
    expect(regexInContains[0]?.children?.map((node) => node.label)).toEqual(["t_101"]);

    const literalSlashInExact = filterLocallySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "/^t_101$/" },
      indexedResults: { "conn:shop": [{ name: "t_101", table_type: "TABLE" }] },
      matchMode: "exact",
    });
    expect(literalSlashInExact[0]?.children).toEqual([]);
  });

  it("handles grouped views, virtual groups, and nested partitions under contains mode", () => {
    const viewGroup: TreeNode = {
      id: "conn:shop@group-views",
      label: "tree.views",
      type: "group-views",
      connectionId: "conn",
      database: "shop",
      isExpanded: true,
      children: [
        { id: "v1", label: "v_order_101", type: "view", connectionId: "conn", database: "shop" },
        { id: "v2", label: "v_order_1001", type: "view", connectionId: "conn", database: "shop" },
      ],
    };
    const vgroupedDb = databaseNode([
      {
        id: "vg-1",
        label: "核心业务",
        type: "table-vgroup",
        children: [tableNode("t_101"), tableNode("t_1001")],
      },
      tableNode("orders", {
        children: [
          {
            id: "conn:shop:orders:__partitions",
            label: "tree.partitions",
            type: "group-partitions",
            children: [tableNode("orders_p101"), tableNode("orders_p1001")],
          },
        ],
      }),
    ]);

    const filteredViews = filterLocallySearchedTables([viewGroup], {
      enabled: true,
      queries: { "conn:shop@group-views": "101" },
      indexedResults: {},
      matchMode: "contains",
    });
    expect(filteredViews[0]?.children?.map((node) => node.label)).toEqual(["v_order_101"]);

    const filteredDb = filterLocallySearchedTables([vgroupedDb], {
      enabled: true,
      queries: { "conn:shop": "101" },
      indexedResults: {},
      matchMode: "contains",
    });
    expect(filteredDb[0]?.children?.map((node) => node.label)).toEqual(["t_101", "orders"]);
    const ordersPartitions = filteredDb[0]?.children?.[1]?.children?.find((group) => group.type === "group-partitions");
    expect(ordersPartitions?.isExpanded).toBe(true);
    expect(ordersPartitions?.children?.map((node) => node.label)).toEqual(["orders_p101"]);
  });

  it("narrows remote table search fuzzy supersets in contains/exact mode while preserving non-table siblings", () => {
    const loadMore: TreeNode = {
      id: "conn:shop:__load_more",
      label: "tree.loadMore",
      type: "load-more",
      connectionId: "conn",
      database: "shop",
    };
    const savedSql: TreeNode = {
      id: "conn:shop:__saved_sql",
      label: "savedSql.queries",
      type: "saved-sql-root",
      connectionId: "conn",
      database: "shop",
    };
    const db = databaseNode([savedSql, tableNode("t_101"), tableNode("t_1001"), tableNode("order_101_bak"), tableNode("memo_table", { comment: "编号101" }), tableNode("v1.0_backup"), loadMore]);

    // Fuzzy mode or disabled leaves the remote tree reference untouched.
    expect(narrowRemotelySearchedTables([db], { enabled: true, queries: { "conn:shop": "101" }, matchMode: "fuzzy" })).toEqual([db]);
    expect(narrowRemotelySearchedTables([db], { enabled: false, queries: { "conn:shop": "101" }, matchMode: "contains" })).toEqual([db]);

    // Contains mode strips backend fuzzy hits like t_1001 while keeping load-more and non-table siblings.
    const contains = narrowRemotelySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "101" },
      matchMode: "contains",
    });
    expect(contains[0]?.children?.map((node) => node.label)).toEqual(["savedSql.queries", "t_101", "order_101_bak", "memo_table", "tree.loadMore"]);

    // Literal dotted table names stay matched in remote contains mode.
    const dotted = narrowRemotelySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "v1.0" },
      matchMode: "contains",
    });
    expect(dotted[0]?.children?.map((node) => node.label)).toEqual(["savedSql.queries", "v1.0_backup", "tree.loadMore"]);

    // Exact mode matches exact table name only and excludes comment-only hits.
    const exact = narrowRemotelySearchedTables([db], {
      enabled: true,
      queries: { "conn:shop": "t_101" },
      matchMode: "exact",
    });
    expect(exact[0]?.children?.map((node) => node.label)).toEqual(["savedSql.queries", "t_101", "tree.loadMore"]);
  });
});
