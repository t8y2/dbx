import { strict as assert } from "node:assert";
import { test } from "vitest";
import { fitCanvasText } from "@/lib/dataGrid/canvasDataGridRenderer";

function measureContext(): CanvasRenderingContext2D {
  return {
    font: "13px sans-serif",
    measureText: (text: string) => ({ width: text.length }),
  } as CanvasRenderingContext2D;
}

test("fitCanvasText measures only a bounded prefix or suffix for long text in narrow cells", () => {
  const ctx = measureContext();
  let measured = 0;
  ctx.measureText = (value) => {
    measured += value.length;
    return { width: value.length } as TextMetrics;
  };
  const value = "start" + "x".repeat(65536) + "final";
  assert.equal(fitCanvasText(ctx, value, 8), "start...");
  assert.equal(fitCanvasText(ctx, value, 8, "right"), "...final");
  assert.ok(measured < 1024, String(measured));
});

test("fitCanvasText grows the measured range until the full value fits or overflows", () => {
  const ctx = measureContext();
  const text = "a".repeat(769);
  assert.equal(fitCanvasText(ctx, text, 769), text);
  assert.equal(fitCanvasText(ctx, text, 768), text.slice(0, 765) + "...");
  assert.equal(fitCanvasText(ctx, text, 400, "right"), "..." + text.slice(-397));
  assert.equal(fitCanvasText(ctx, text, 1), "...");
});
