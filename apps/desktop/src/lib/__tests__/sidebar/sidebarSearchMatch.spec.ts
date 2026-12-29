import { describe, expect, it } from "vitest";
import { matchSidebarLabel } from "@/lib/sidebar/sidebarSearch";
import { filterSidebarTree } from "@/lib/sidebar/sidebarSearchTree";
import type { TreeNode } from "@/types/database";

describe("sidebar label matching ladder", () => {
  it.each([
    ["orders", "orders", "exact"],
    ["orders_2024", "ORD", "prefix"],
    ["sys_orders", "ord", "word-prefix"],
    ["camelCaseTable", "case", "word-prefix"],
    ["customer_orders", "omer", "substring"],
    ["system_exception_log", "sel", "abbreviation"],
    ["订单中心", "DDZX", "pinyin-prefix"],
    ["生产MySQL", "scmysql", "pinyin-prefix"],
    ["本地测试库", "bdc", "pinyin-prefix"],
    ["本地测试库", "bdk", "pinyin-subsequence"],
    ["财务总库", "总", "substring"],
    ["del_order", "delo", "word-prefix"],
    ["system_exception_log", "exclog", "abbreviation"],
    ["T_Erp_Nc_SuPlan_List", "erpncs", "substring"],
  ] as const)("%s matches %s as %s", (label, query, kind) => {
    expect(matchSidebarLabel(label, query)?.kind).toBe(kind);
  });

  it("rejects labels that do not contain the query characters in order", () => {
    expect(matchSidebarLabel("本地测试库", "kdb")).toBeNull();
    expect(matchSidebarLabel("本地测试库", "")).toBeNull();
    expect(matchSidebarLabel("customer_orders", "zzq")).toBeNull();
    expect(matchSidebarLabel("orders", "sredro")).toBeNull();
    expect(matchSidebarLabel("ab", "abc")).toBeNull();
  });

  it("keeps matching non-ASCII queries and labels", () => {
    expect(matchSidebarLabel("Über_Tabelle", "über")?.kind).toBe("prefix");
    expect(matchSidebarLabel("用户_订单", "订单")?.kind).toBe("word-prefix");
    expect(matchSidebarLabel("Σίσυφος_Table", "σίσ")?.kind).toBe("prefix");
  });

  it("honours the stricter modes", () => {
    expect(matchSidebarLabel("customer_orders", "omer", { matchMode: "contains" })?.kind).toBe("substring");
    expect(matchSidebarLabel("customer_orders", "orders", { matchMode: "edges" })?.kind).toBe("suffix");
    expect(matchSidebarLabel("customer_orders", "omer", { matchMode: "edges" })).toBeNull();
    expect(matchSidebarLabel("del_order", "delo", { matchMode: "contains" })).toBeNull();
  });

  it.each([{ matchMode: "contains" }, { matchMode: "edges" }, { matchMode: "exact" }, { regexMode: true }] as const)("keeps pinyin out of %o", (options) => {
    expect(matchSidebarLabel("订单中心", "ddzx", options)).toBeNull();
  });

  it("ranks connection and group names, comments and aliases on the same ladder", () => {
    const nodes: TreeNode[] = [
      { id: "alias", type: "connection", label: "Local", searchAliases: ["本地测试库"] },
      { id: "group", type: "connection-group", label: "本地库" },
      { id: "comment", type: "connection", label: "Dev", comment: "本地库备份" },
      { id: "abbreviation", type: "connection", label: "backup_dev_keys" },
      { id: "literal", type: "connection", label: "xdbdk1" },
      { id: "table", type: "table", label: "本地库", comment: "本地测试库" },
    ];
    expect(filterSidebarTree(nodes, "bdk", new Set()).map((node) => node.id)).toEqual(["literal", "abbreviation", "group", "comment", "alias"]);
  });

  it("applies regex queries to the original label", () => {
    expect(matchSidebarLabel("Order_2024", "^Order_\\d+$", { regexMode: true })?.kind).toBe("regex");
    expect(matchSidebarLabel("my_Order_2024", "^Order_\\d+$", { regexMode: true })).toBeNull();
  });
});
