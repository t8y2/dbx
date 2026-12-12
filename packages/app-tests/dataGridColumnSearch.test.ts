import { strict as assert } from "node:assert";
import { test } from "vitest";
import { buildVisibleColumnSearchCandidates, computeColumnSearchScrollLeft, findMatchingGridColumns } from "../../apps/desktop/src/lib/dataGrid/dataGridColumnSearch";

test("matches visible column names in visual order and excludes hidden columns", () => {
  const candidates = buildVisibleColumnSearchCandidates({
    columns: ["id", "secret_status", "payment_status", "order_status"],
    visibleColumnIndexes: [0, 3, 2],
  });

  const matches = findMatchingGridColumns(candidates, "status");
  assert.deepEqual(matches, [
    { actualIndex: 3, visibleIndex: 1, matchKind: "name" },
    { actualIndex: 2, visibleIndex: 2, matchKind: "name" },
  ]);
});

test("ranks direct column-name matches ahead of source-column and comment matches", () => {
  const candidates = buildVisibleColumnSearchCandidates({
    columns: ["note", "status_alias", "order_status"],
    visibleColumnIndexes: [0, 1, 2],
    sourceColumns: [undefined, "delivery_status", "order_status"],
    columnComments: ["status memo", undefined, "订单状态"],
  });

  const matches = findMatchingGridColumns(candidates, "status");
  assert.deepEqual(
    matches.map((match) => [match.actualIndex, match.matchKind]),
    [
      [1, "name"],
      [2, "name"],
      [0, "comment"],
    ],
  );
});

test("centers off-screen columns inside the unfrozen viewport and skips frozen columns", () => {
  assert.equal(
    computeColumnSearchScrollLeft({
      visibleColIdx: 0,
      frozenColumnCount: 1,
      colLeft: 48,
      colWidth: 120,
      pinnedLeftWidth: 168,
      currentScrollLeft: 300,
      viewportWidth: 900,
      scrollWidth: 3200,
    }),
    null,
  );

  const targetLeft = computeColumnSearchScrollLeft({
    visibleColIdx: 15,
    frozenColumnCount: 1,
    colLeft: 2000,
    colWidth: 140,
    pinnedLeftWidth: 168,
    currentScrollLeft: 0,
    viewportWidth: 900,
    scrollWidth: 3200,
  });
  assert.equal(targetLeft, 1536);
});
