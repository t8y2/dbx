import { describe, expect, it } from "vitest";
import { documentQueryMenuDetail, documentQueryMenuPosition } from "../documentQueryMenu";
import type { MongoCompletionItem } from "../mongoCompletion";

const rect = { left: 200, bottom: 32, width: 240 };
const field: MongoCompletionItem = { label: "customer_id", type: "column", detail: "observed field · string", boost: 1 };

describe("MongoDB document query menu", () => {
  it("keeps the type and leaves operator descriptions intact", () => {
    expect(documentQueryMenuDetail(field)).toBe("string");
    expect(documentQueryMenuDetail({ ...field, detail: "observed field" })).toBe("");
    expect(documentQueryMenuDetail({ ...field, type: "keyword", label: "$eq", detail: "comparison" })).toBe("comparison");
  });

  it("grows with the longest field, including wide characters, up to 600px", () => {
    const width = (label: string) => documentQueryMenuPosition(rect, 1024, [field, { ...field, label }]).width;
    expect(width("id")).toBe(360);
    expect(width("地址".repeat(10))).toBeGreaterThan(360);
    expect(width("地址".repeat(10))).toBe(width("x".repeat(40)));
    expect(width("x".repeat(100))).toBe(600);
  });

  it("keeps both margins on narrow windows", () => {
    expect(documentQueryMenuPosition(rect, 320, [field])).toMatchObject({ left: 8, width: 304 });
  });
});
