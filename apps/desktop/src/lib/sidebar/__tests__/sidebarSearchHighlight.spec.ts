import { describe, expect, it } from "vitest";
import { createSidebarHighlightMatcher, matchSidebarHighlightRanges, matchSidebarLabel, type SidebarSearchHighlightRange } from "@/lib/sidebar/sidebarSearch";
import { buildHighlightSegments, collectScopedSidebarSearchQueries, createSidebarSearchHighlightResolver, matchJoinedAliasHighlightRanges, projectHiddenPrefixHighlightRanges } from "@/lib/sidebar/sidebarSearchHighlight";
import { splitQualifiedTableQuery } from "@/lib/sidebar/sidebarSearchTree";
import type { TreeNode } from "@/types/database";

function highlightedTexts(text: string, ranges: readonly SidebarSearchHighlightRange[]): string[] {
  const segments = buildHighlightSegments(text, ranges);
  if (!segments) return [];
  return segments.filter((segment) => segment.matched).map((segment) => segment.text);
}

describe("sidebar search highlight ranges", () => {
  it("highlights the original characters selected by pinyin initials, skipping symbols and gaps", () => {
    expect(highlightedTexts("本地测试库", matchSidebarHighlightRanges("本地测试库", "bdk"))).toEqual(["本地", "库"]);
    expect(highlightedTexts("📦生产_MySQL", matchSidebarHighlightRanges("📦生产_MySQL", "SCMy"))).toEqual(["生产", "My"]);
    expect(matchSidebarHighlightRanges("订单中心", "ddzx", { matchMode: "contains" })).toEqual([]);
  });

  it("highlights all non-overlapping literal occurrences in fuzzy and contains modes", () => {
    expect(highlightedTexts("member_item", matchSidebarHighlightRanges("member_item", "m"))).toEqual(["m", "m", "m"]);
    expect(highlightedTexts("sys_user_to_user", matchSidebarHighlightRanges("sys_user_to_user", "user"))).toEqual(["user", "user"]);
    expect(highlightedTexts("dict_item", matchSidebarHighlightRanges("dict_item", "m", { matchMode: "contains" }))).toEqual(["m"]);
    expect(matchSidebarHighlightRanges("system_exception_log", "sel", { matchMode: "contains" })).toEqual([]);
  });

  it("highlights exact and edges modes strictly", () => {
    expect(matchSidebarHighlightRanges("orders", "orders", { matchMode: "exact" })).toEqual([[0, 6]]);
    expect(matchSidebarHighlightRanges("orders_archive", "orders", { matchMode: "exact" })).toEqual([]);
    expect(matchSidebarHighlightRanges("/orders/", "/orders/", { matchMode: "exact" })).toEqual([[0, 8]]);

    expect(matchSidebarHighlightRanges("order_history_order", "order", { matchMode: "edges" })).toEqual([
      [0, 5],
      [14, 19],
    ]);
    expect(matchSidebarHighlightRanges("abc_order_xyz", "order", { matchMode: "edges" })).toEqual([]);
    expect(matchSidebarHighlightRanges("user_orders", "orders", { matchMode: "edges" })).toEqual([[5, 11]]);
  });

  it("highlights abbreviation, within-word subsequence, separator-blind, and word-prefix concatenation in fuzzy mode", () => {
    // Abbreviation
    expect(matchSidebarHighlightRanges("system_exception_log", "sel")).toEqual([
      [0, 1],
      [7, 8],
      [17, 18],
    ]);
    expect(highlightedTexts("camelCaseTable", matchSidebarHighlightRanges("camelCaseTable", "cct"))).toEqual(["c", "C", "T"]);

    // Within-word subsequence: "user_orders" -> o(5), d(7), r(9)
    expect(matchSidebarHighlightRanges("user_orders", "odr")).toEqual([
      [5, 6],
      [7, 8],
      [9, 10],
    ]);
    expect(highlightedTexts("t_1001", matchSidebarHighlightRanges("t_1001", "101"))).toEqual(["10", "1"]);

    // Separator-blind skips separator characters
    expect(matchSidebarHighlightRanges("del_order", "delo")).toEqual([
      [0, 3],
      [4, 5],
    ]);
    expect(highlightedTexts("del_order", matchSidebarHighlightRanges("del_order", "elo"))).toEqual(["el", "o"]);

    // Word-segment prefix concatenation
    expect(matchSidebarHighlightRanges("system_exception_log", "exclog")).toEqual([
      [7, 10],
      [17, 20],
    ]);
    expect(highlightedTexts("system_exception_log", matchSidebarHighlightRanges("system_exception_log", "syslog"))).toEqual(["sys", "log"]);
  });

  it("handles explicit regex mode, slash-delimited regex, invalid regex, and zero-length regex safely", () => {
    expect(highlightedTexts("order_2025_2026", matchSidebarHighlightRanges("order_2025_2026", "\\d{4}", { regexMode: true }))).toEqual(["2025", "2026"]);
    expect(highlightedTexts("user_orders", matchSidebarHighlightRanges("user_orders", "/ord\\w*/"))).toEqual(["orders"]);
    expect(matchSidebarHighlightRanges("user_orders", "[unclosed", { regexMode: true })).toEqual([]);
    expect(matchSidebarHighlightRanges("user_orders", "/[unclosed/")).toEqual([]);
    expect(matchSidebarHighlightRanges("orders", "^", { regexMode: true })).toEqual([]);
    expect(matchSidebarHighlightRanges("orders", "a*", { regexMode: true })).toEqual([]);
  });

  it("uses the same contextual case folding as filtering when the folded length changes", () => {
    const label = "İΣ";
    const query = "i\u0307ς";
    expect(matchSidebarLabel(label, query, { matchMode: "exact" })?.kind).toBe("exact");
    expect(highlightedTexts(label, matchSidebarHighlightRanges(label, query, { matchMode: "exact" }))).toEqual([label]);
    expect(highlightedTexts(label, matchSidebarHighlightRanges(label, "ς", { matchMode: "contains" }))).toEqual(["Σ"]);
  });

  it("handles Unicode case-folding length changes safely without out-of-bounds slicing", () => {
    const label = "İ_user";
    const ranges = matchSidebarHighlightRanges(label, "user");
    const segments = buildHighlightSegments(label, ranges);
    expect(segments?.map((segment) => segment.text).join("")).toBe(label);
    expect(segments?.filter((segment) => segment.matched).map((segment) => segment.text)).toEqual(["user"]);
  });
});

describe("hidden prefix projection and alias highlight mapping", () => {
  it("maps ranges after a hidden table prefix and falls back to ellipsis when only the hidden prefix matches", () => {
    // raw: "t_sys_user" (hidden "t_" length 2) -> displayed: "...sys_user"
    const visibleRanges = projectHiddenPrefixHighlightRanges("t_sys_user".length, 2, [[2, 5]]);
    expect(highlightedTexts("...sys_user", visibleRanges)).toEqual(["sys"]);

    // Match spans across hidden prefix and visible suffix
    const spanningRanges = projectHiddenPrefixHighlightRanges("t_sys_user".length, 2, [[0, 5]]);
    expect(highlightedTexts("...sys_user", spanningRanges)).toEqual(["sys"]);

    // Match sits entirely inside hidden prefix
    const hiddenOnlyRanges = projectHiddenPrefixHighlightRanges("t_sys_user".length, 2, [[0, 2]]);
    expect(highlightedTexts("...sys_user", hiddenOnlyRanges)).toEqual(["..."]);
  });

  it("matches each Elasticsearch alias independently onto the comma-joined display string", () => {
    const aliases = ["orders_read", "orders_write"];
    const matcher = createSidebarHighlightMatcher("ow");
    const ranges = matchJoinedAliasHighlightRanges(aliases, matcher);
    expect(highlightedTexts("orders_read, orders_write", ranges)).toEqual(["o", "w"]);
    expect(ranges).toEqual([
      [13, 14],
      [20, 21],
    ]);
  });
});

describe("createSidebarSearchHighlightResolver", () => {
  it("limits pinyin highlights to connection and group results", () => {
    const resolve = createSidebarSearchHighlightResolver({ globalQuery: "ddzx", regexMode: false, matchMode: "fuzzy", qualifiedGlobalSearch: null, scopedTableQueries: null, scopedIndexQueries: null })!;
    const label = "订单中心";
    const expected = [label];
    expect(highlightedTexts(label, resolve({ id: "g", type: "connection-group", label })!.matchLabel(label))).toEqual(expected);
    expect(highlightedTexts(label, resolve({ id: "c", type: "connection", label })!.matchComment!(label))).toEqual(expected);
    expect(resolve({ id: "t", type: "table", label })?.matchLabel(label)).toEqual([]);
  });

  it("returns null when no global or scoped search is active", () => {
    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: null,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    });
    expect(resolver).toBeNull();
  });

  it("skips structural groups, hidden utility nodes, and type-excluded ancestors", () => {
    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "user",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: null,
      searchableNodeTypes: new Set(["table"]),
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;

    const dbNode: TreeNode = { id: "db", label: "user_db", type: "database" };
    const groupNode: TreeNode = { id: "g", label: "tree.tables", type: "group-tables" };
    const utilityNode: TreeNode = { id: "u", label: "user_admin", type: "user-admin" };
    const savedSqlRoot: TreeNode = { id: "q", label: "savedSql.queries", type: "saved-sql-root" };
    const linkedServerRoot: TreeNode = { id: "ls", label: "tree.linkedServers", type: "linked-server-root" };
    const tableNode: TreeNode = { id: "t", label: "sys_user", type: "table", comment: "用户表" };

    expect(resolver(dbNode)).toBeNull();
    expect(resolver(groupNode)).toBeNull();
    expect(resolver(utilityNode)).toBeNull();
    expect(resolver(savedSqlRoot)).toBeNull();
    expect(resolver(linkedServerRoot)).toBeNull();
    expect(resolver(tableNode)?.matchLabel("sys_user")).toEqual([[4, 8]]);
    expect(resolver(tableNode)?.matchComment).not.toBeNull();

    const unconstrained = createSidebarSearchHighlightResolver({
      globalQuery: "queries",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: null,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;
    const savedSqlFile: TreeNode = { id: "qf", label: "user_queries.sql", type: "saved-sql-file" };
    expect(unconstrained(savedSqlRoot)).toBeNull();
    expect(unconstrained(linkedServerRoot)).toBeNull();
    expect(unconstrained(savedSqlFile)?.matchLabel("user_queries.sql")).toEqual([[5, 12]]);
  });

  it("disables comment and secondary highlighting in exact non-regex mode", () => {
    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "orders",
      regexMode: false,
      matchMode: "exact",
      qualifiedGlobalSearch: null,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;

    const esNode: TreeNode = { id: "es:orders", label: "orders", type: "elasticsearch-index", comment: "orders", searchAliases: ["orders"] };
    const matcher = resolver(esNode)!;
    expect(matcher.matchLabel("orders")).toEqual([[0, 6]]);
    expect(matcher.matchComment).toBeNull();
    expect(matcher.matchSecondary).toBeNull();
  });

  it("resolves qualified schema.table queries and distinguishes leveled vs flat databases", () => {
    const qualified = splitQualifiedTableQuery("app.orders");
    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "app.orders",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: qualified,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;

    const flatDb: TreeNode = { id: "c:app", label: "app", type: "database", database: "app", children: [{ id: "c:app:orders", label: "orders", type: "table", database: "app" }] };
    const leveledDb: TreeNode = { id: "c:app2", label: "app", type: "database", database: "app", children: [{ id: "c:app2:app", label: "app", type: "schema", database: "app", schema: "app" }] };
    const schemaNode: TreeNode = { id: "c:app2:app", label: "app", type: "schema", database: "app", schema: "app" };
    const tableNode: TreeNode = { id: "c:app:orders", label: "user_orders", type: "table", database: "app" };

    expect(resolver(flatDb)?.matchLabel("app")).toEqual([[0, 3]]);
    expect(resolver(leveledDb)).toBeNull();
    expect(resolver(schemaNode)?.matchLabel("app")).toEqual([[0, 3]]);
    expect(resolver(tableNode)?.matchLabel("user_orders")).toEqual([[5, 11]]);
  });

  it("does not highlight unrelated tables, schemas, or connection groups under a dotted connection match", () => {
    const qualifiedIp = splitQualifiedTableQuery("10.0.1");
    const ipResolver = createSidebarSearchHighlightResolver({
      globalQuery: "10.0.1",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: qualifiedIp,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;

    const groupNode: TreeNode = { id: "grp-1", label: "cluster_1", type: "connection-group" };
    const connNode: TreeNode = { id: "conn-1", label: "10.0.1.2", type: "connection", connectionId: "conn-1" };
    const unrelatedTable: TreeNode = { id: "conn-1:mydb:t_1", label: "t_1", type: "table", connectionId: "conn-1", database: "mydb" };

    expect(ipResolver(groupNode)).toBeNull();
    expect(ipResolver(connNode)?.matchLabel("10.0.1.2")).toEqual([[0, 6]]);
    expect(ipResolver(unrelatedTable)).toBeNull();

    const threePart = splitQualifiedTableQuery("db1.public.orders");
    const threePartResolver = createSidebarSearchHighlightResolver({
      globalQuery: "db1.public.orders",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: threePart,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;

    const matchingSchema: TreeNode = { id: "c:db1:public", label: "public", type: "schema", database: "db1", schema: "public" };
    const otherDbSchema: TreeNode = { id: "c:db2:public", label: "public", type: "schema", database: "db2", schema: "public" };
    const matchingTable: TreeNode = { id: "c:db1:public:orders", label: "orders", type: "table", database: "db1", schema: "public" };
    const otherDbTable: TreeNode = { id: "c:db2:public:orders", label: "orders", type: "table", database: "db2", schema: "public" };

    expect(threePartResolver(matchingSchema)?.matchLabel("public")).toEqual([[0, 6]]);
    expect(threePartResolver(otherDbSchema)).toBeNull();
    expect(threePartResolver(matchingTable)?.matchLabel("orders")).toEqual([[0, 6]]);
    expect(threePartResolver(otherDbTable)).toBeNull();
  });

  it("collects and merges stacked global and local table search queries including vgroups and ES index search", () => {
    const vgroupTable: TreeNode = { id: "t1", label: "app_user", type: "table", comment: "核心用户" };
    const tableGroup: TreeNode = {
      id: "db1:tables",
      label: "tree.tables",
      type: "group-tables",
      children: [{ id: "vg1", label: "业务表", type: "table-vgroup", children: [vgroupTable] }],
    };
    const database: TreeNode = { id: "db1", label: "app_db", type: "database", children: [tableGroup] };
    const esIndex: TreeNode = { id: "es:idx1", label: "logs_2026", type: "elasticsearch-index", searchAliases: ["app_logs"] };
    const esConn: TreeNode = { id: "es", connectionId: "es", label: "ES", type: "connection", children: [esIndex] };

    const scoped = collectScopedSidebarSearchQueries({
      nodes: [database, esConn],
      tableQueries: { "db1:tables": "user" },
      indexQueries: { es: "logs" },
      indexSearchConnectionIds: new Set(["es"]),
      includeIndexSearch: true,
    });

    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "app",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: null,
      scopedTableQueries: scoped.scopedTableQueries,
      scopedIndexQueries: scoped.scopedIndexQueries,
    })!;

    // Stacked global ("app") + local ("user") highlights both on app_user
    expect(highlightedTexts("app_user", resolver(vgroupTable)!.matchLabel("app_user"))).toEqual(["app", "user"]);
    // ES index highlights both global ("app") and scoped ("logs")
    expect(highlightedTexts("logs_2026", resolver(esIndex)!.matchLabel("logs_2026"))).toEqual(["logs"]);
    expect(highlightedTexts("app_logs", resolver(esIndex)!.matchSecondary!("app_logs"))).toEqual(["app", "logs"]);
  });

  it("memoizes node matchers per resolver instance so TreeItem caches can hit", () => {
    const resolver = createSidebarSearchHighlightResolver({
      globalQuery: "user",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: null,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;
    const tableNode: TreeNode = { id: "t1", label: "sys_user", type: "table" };

    const first = resolver(tableNode);
    const second = resolver(tableNode);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });

  it("resolves Doris three-part catalog.database.table queries and MongoDB database nodes", () => {
    const dorisQuery = splitQualifiedTableQuery("hive.sales.orders");
    const dorisResolver = createSidebarSearchHighlightResolver({
      globalQuery: "hive.sales.orders",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: dorisQuery,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;

    const hiveCatalog: TreeNode = { id: "c:hive", label: "hive", type: "doris-catalog", catalog: "hive" };
    const matchingSalesDb: TreeNode = {
      id: "c:hive:sales",
      label: "sales",
      type: "database",
      catalog: "hive",
      database: "sales",
      children: [{ id: "c:hive:sales:orders", label: "orders", type: "table", catalog: "hive", database: "sales" }],
    };
    const otherCatalogSalesDb: TreeNode = {
      id: "c:other:sales",
      label: "sales",
      type: "database",
      catalog: "other",
      database: "sales",
      children: [{ id: "c:other:sales:orders", label: "orders", type: "table", catalog: "other", database: "sales" }],
    };
    const matchingTable: TreeNode = matchingSalesDb.children![0]!;

    expect(dorisResolver(hiveCatalog)?.matchLabel("hive")).toEqual([[0, 4]]);
    expect(dorisResolver(matchingSalesDb)?.matchLabel("sales")).toEqual([[0, 5]]);
    expect(dorisResolver(otherCatalogSalesDb)).toBeNull();
    expect(dorisResolver(matchingTable)?.matchLabel("orders")).toEqual([[0, 6]]);

    const mongoQuery = splitQualifiedTableQuery("shop.users");
    const mongoResolver = createSidebarSearchHighlightResolver({
      globalQuery: "shop.users",
      regexMode: false,
      matchMode: "fuzzy",
      qualifiedGlobalSearch: mongoQuery,
      scopedTableQueries: null,
      scopedIndexQueries: null,
    })!;
    const mongoDb: TreeNode = { id: "m:shop", label: "shop", type: "mongo-db", database: "shop" };
    const mongoCollection: TreeNode = { id: "m:shop:users", label: "users", type: "mongo-collection", database: "shop" };

    expect(mongoResolver(mongoDb)?.matchLabel("shop")).toEqual([[0, 4]]);
    expect(mongoResolver(mongoCollection)?.matchLabel("users")).toEqual([[0, 5]]);
    expect(dorisResolver(mongoDb)).toBeNull();
  });

  it("applies matchMode (contains/exact) to scoped database table search highlights and partition children (#16496)", () => {
    const matchedPartition: TreeNode = { id: "p1", label: "orders_p101", type: "table" };
    const parentTable: TreeNode = {
      id: "t-parent",
      label: "orders",
      type: "table",
      children: [{ id: "t-parent:__partitions", label: "tree.partitions", type: "group-partitions", children: [matchedPartition] }],
    };
    const exactTable: TreeNode = { id: "t1", label: "t_101", type: "table", comment: "批次101" };
    const fuzzyOnlyTable: TreeNode = { id: "t2", label: "t_1001", type: "table", comment: "批次1001" };
    const dottedTable: TreeNode = { id: "t3", label: "v1.0_backup", type: "table" };
    const database: TreeNode = {
      id: "conn:shop",
      label: "shop",
      type: "database",
      children: [exactTable, fuzzyOnlyTable, parentTable, dottedTable],
    };

    const scoped = collectScopedSidebarSearchQueries({
      nodes: [database],
      tableQueries: { "conn:shop": "101" },
      indexQueries: {},
      indexSearchConnectionIds: new Set(),
      includeIndexSearch: false,
    });

    const containsResolver = createSidebarSearchHighlightResolver({
      globalQuery: "",
      regexMode: false,
      matchMode: "contains",
      qualifiedGlobalSearch: null,
      scopedTableQueries: scoped.scopedTableQueries,
      scopedIndexQueries: null,
    })!;
    expect(highlightedTexts("t_101", containsResolver(exactTable)!.matchLabel("t_101"))).toEqual(["101"]);
    expect(highlightedTexts("批次101", containsResolver(exactTable)!.matchComment!("批次101"))).toEqual(["101"]);
    expect(containsResolver(fuzzyOnlyTable)!.matchLabel("t_1001")).toEqual([]);
    expect(highlightedTexts("orders_p101", containsResolver(matchedPartition)!.matchLabel("orders_p101"))).toEqual(["101"]);

    const exactScoped = collectScopedSidebarSearchQueries({
      nodes: [database],
      tableQueries: { "conn:shop": "t_101" },
      indexQueries: {},
      indexSearchConnectionIds: new Set(),
      includeIndexSearch: false,
    });
    const exactResolver = createSidebarSearchHighlightResolver({
      globalQuery: "",
      regexMode: false,
      matchMode: "exact",
      qualifiedGlobalSearch: null,
      scopedTableQueries: exactScoped.scopedTableQueries,
      scopedIndexQueries: null,
    })!;
    expect(highlightedTexts("t_101", exactResolver(exactTable)!.matchLabel("t_101"))).toEqual(["t_101"]);
    expect(exactResolver(exactTable)!.matchComment).toBeNull();
    expect(exactResolver(fuzzyOnlyTable)!.matchLabel("t_1001")).toEqual([]);

    const dottedScoped = collectScopedSidebarSearchQueries({
      nodes: [database],
      tableQueries: { "conn:shop": "v1.0" },
      indexQueries: {},
      indexSearchConnectionIds: new Set(),
      includeIndexSearch: false,
    });
    const dottedResolver = createSidebarSearchHighlightResolver({
      globalQuery: "",
      regexMode: false,
      matchMode: "contains",
      qualifiedGlobalSearch: null,
      scopedTableQueries: dottedScoped.scopedTableQueries,
      scopedIndexQueries: null,
    })!;
    expect(highlightedTexts("v1.0_backup", dottedResolver(dottedTable)!.matchLabel("v1.0_backup"))).toEqual(["v1.0"]);
  });
});
