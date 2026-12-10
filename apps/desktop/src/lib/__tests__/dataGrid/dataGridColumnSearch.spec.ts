import { describe, expect, it } from "vitest";
import { buildVisibleColumnSearchCandidates, computeColumnSearchScrollLeft, findMatchingGridColumns } from "@/lib/dataGrid/dataGridColumnSearch";

describe("dataGridColumnSearch", () => {
  it("builds candidates strictly in visible order and skips hidden columns", () => {
    const candidates = buildVisibleColumnSearchCandidates({
      columns: ["id", "hidden_status", "order_status", "id"],
      displayColumnNames: ["id", "hidden_status", "order_status", "id (2)"],
      visibleColumnIndexes: [2, 0, 3],
      sourceColumns: ["id", "hidden_status", "ord_sts", "id"],
      columnComments: ["Primary key", "Hidden", "订单状态", "Joined ID"],
    });

    expect(candidates).toEqual([
      { actualIndex: 2, visibleIndex: 0, name: "order_status", sourceName: "ord_sts", comment: "订单状态" },
      { actualIndex: 0, visibleIndex: 1, name: "id", sourceName: "id", comment: "Primary key" },
      { actualIndex: 3, visibleIndex: 2, name: "id (2)", rawName: "id", sourceName: "id", comment: "Joined ID" },
    ]);
  });

  it("matches column names case-insensitively by default and prioritizes name hits over source/comment hits", () => {
    const candidates = buildVisibleColumnSearchCandidates({
      columns: ["remark", "order_status", "aliased_col", "payment_status"],
      visibleColumnIndexes: [0, 1, 2, 3],
      sourceColumns: [undefined, undefined, "delivery_status", undefined],
      columnComments: ["Tracks status changes", "订单状态", undefined, "支付状态"],
    });

    expect(findMatchingGridColumns(candidates, "STATUS")).toEqual([
      { actualIndex: 1, visibleIndex: 1, matchKind: "name" },
      { actualIndex: 3, visibleIndex: 3, matchKind: "name" },
      { actualIndex: 0, visibleIndex: 0, matchKind: "comment" },
      { actualIndex: 2, visibleIndex: 2, matchKind: "source" },
    ]);

    expect(findMatchingGridColumns(candidates, "订单")).toEqual([{ actualIndex: 1, visibleIndex: 1, matchKind: "comment" }]);
  });

  it("respects caseSensitive matching and ignores blank queries", () => {
    const candidates = buildVisibleColumnSearchCandidates({
      columns: ["User_ID", "user_id", "ORDER_ID"],
      visibleColumnIndexes: [0, 1, 2],
    });

    expect(findMatchingGridColumns(candidates, "   ")).toEqual([]);
    expect(findMatchingGridColumns(candidates, "User", { caseSensitive: true })).toEqual([{ actualIndex: 0, visibleIndex: 0, matchKind: "name" }]);
    expect(findMatchingGridColumns(candidates, "USER", { caseSensitive: true })).toEqual([]);
    expect(findMatchingGridColumns(candidates, "USER", { caseSensitive: false }).map((item) => item.actualIndex)).toEqual([0, 1]);
  });

  it("computes horizontal scroll targets cleanly for frozen, already-visible, off-screen, and wide columns", () => {
    // Frozen columns never scroll.
    expect(
      computeColumnSearchScrollLeft({
        visibleColIdx: 0,
        frozenColumnCount: 1,
        colLeft: 48,
        colWidth: 120,
        pinnedLeftWidth: 168,
        currentScrollLeft: 500,
        viewportWidth: 800,
        scrollWidth: 3000,
      }),
    ).toBeNull();

    // Column already completely inside the unfrozen viewport stays put.
    expect(
      computeColumnSearchScrollLeft({
        visibleColIdx: 3,
        frozenColumnCount: 1,
        colLeft: 400,
        colWidth: 120,
        pinnedLeftWidth: 168,
        currentScrollLeft: 100,
        viewportWidth: 800,
        scrollWidth: 3000,
      }),
    ).toBeNull();

    // Off-screen column on the right is centered within the unfrozen viewport.
    expect(
      computeColumnSearchScrollLeft({
        visibleColIdx: 12,
        frozenColumnCount: 1,
        colLeft: 1800,
        colWidth: 120,
        pinnedLeftWidth: 168,
        currentScrollLeft: 0,
        viewportWidth: 800,
        scrollWidth: 3000,
      }),
    ).toBe(1376);

    // Clamps to maxScrollLeft near the right edge.
    expect(
      computeColumnSearchScrollLeft({
        visibleColIdx: 20,
        frozenColumnCount: 0,
        colLeft: 2880,
        colWidth: 120,
        pinnedLeftWidth: 48,
        currentScrollLeft: 0,
        viewportWidth: 800,
        scrollWidth: 3000,
      }),
    ).toBe(2200);

    // Column clipped behind frozen columns on the left scrolls back cleanly.
    expect(
      computeColumnSearchScrollLeft({
        visibleColIdx: 2,
        frozenColumnCount: 1,
        colLeft: 200,
        colWidth: 120,
        pinnedLeftWidth: 168,
        currentScrollLeft: 400,
        viewportWidth: 800,
        scrollWidth: 3000,
      }),
    ).toBe(0);

    // Unmeasured viewport (happy-dom) still computes a deterministic left offset.
    expect(
      computeColumnSearchScrollLeft({
        visibleColIdx: 10,
        frozenColumnCount: 0,
        colLeft: 1200,
        colWidth: 120,
        pinnedLeftWidth: 48,
        currentScrollLeft: 0,
        viewportWidth: 0,
        scrollWidth: 0,
      }),
    ).toBe(1152);
  });
});
