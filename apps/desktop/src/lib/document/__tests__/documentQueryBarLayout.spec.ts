import { describe, expect, it } from "vitest";
import { clampDocumentQueryManualHeight, clampDocumentQuerySplitWidth, resolveDocumentQueryInputHeight } from "@/lib/document/documentQueryBarLayout";

describe("documentQueryBarLayout", () => {
  it("gives the filter pane wider default space while allowing narrow sort compaction", () => {
    expect(clampDocumentQuerySplitWidth({ containerWidth: 1000 })).toBe(650);
    expect(clampDocumentQuerySplitWidth({ containerWidth: 1000, desiredWidth: 960 })).toBe(880);
    expect(clampDocumentQuerySplitWidth({ containerWidth: 1000, desiredWidth: 40 })).toBe(120);
  });

  it("falls back to balanced split in very narrow containers", () => {
    expect(clampDocumentQuerySplitWidth({ containerWidth: 200, desiredWidth: 180 })).toBe(100);
    expect(clampDocumentQuerySplitWidth({ containerWidth: 0, desiredWidth: 300 })).toBe(0);
  });

  it("auto-grows up to the raised ceiling and respects manual vertical resizing", () => {
    expect(resolveDocumentQueryInputHeight(14, null)).toBe(20);
    expect(resolveDocumentQueryInputHeight(160, null)).toBe(160);
    expect(resolveDocumentQueryInputHeight(400, null)).toBe(220);

    expect(clampDocumentQueryManualHeight(12)).toBe(24);
    expect(clampDocumentQueryManualHeight(180)).toBe(180);
    expect(clampDocumentQueryManualHeight(600)).toBe(360);
    expect(resolveDocumentQueryInputHeight(20, 180)).toBe(180);
  });
});
