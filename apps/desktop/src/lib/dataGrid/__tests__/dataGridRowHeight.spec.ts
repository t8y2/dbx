import { describe, expect, it } from "vitest";
import { dataGridRowHeight } from "../canvasDataGridRenderer";

describe("data grid row height", () => {
  it("preserves the original height for existing font sizes by default", () => {
    expect(dataGridRowHeight(8)).toBe(26);
    expect(dataGridRowHeight(13, "auto")).toBe(26);
    expect(dataGridRowHeight(20, "auto")).toBe(33);
  });

  it("applies padding above and below the text while leaving room for checkboxes", () => {
    expect(dataGridRowHeight(13, 0)).toBe(16);
    expect(dataGridRowHeight(13, 12)).toBe(40);
    expect(dataGridRowHeight(20, 2)).toBe(28);
    expect(dataGridRowHeight(8, 0)).toBe(15);
  });
});
