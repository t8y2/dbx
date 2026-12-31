import { strict as assert } from "node:assert";
import { test } from "vitest";
import { MAX_CANVAS_DATA_GRID_SCROLL_HEIGHT, dataGridRowHeight, resolveDataGridRenderMode } from "../../apps/desktop/src/lib/dataGrid/canvasDataGridRenderer.ts";

test("a DOM preference only falls back for results above the safe layout height", () => {
  const limit = MAX_CANVAS_DATA_GRID_SCROLL_HEIGHT;
  const rowCount = 1_562_062;
  const rowHeight = dataGridRowHeight(13);
  assert.equal(resolveDataGridRenderMode("dom", rowCount, rowHeight), "canvas");
  assert.equal(resolveDataGridRenderMode("dom", limit / 32, 32), "dom");
  assert.equal(resolveDataGridRenderMode("dom", limit / 32 + 1, 32), "canvas");
  assert.equal(resolveDataGridRenderMode("dom", limit / 32, 33), "canvas");
  assert.equal(resolveDataGridRenderMode("dom", 20, rowHeight), "dom");
  assert.equal(resolveDataGridRenderMode("canvas", 20, rowHeight), "canvas");
});
