import { describe, it, expect } from "vitest";
import { excelValueMappings } from "@/lib/table/excelValueMappings";

describe("excelValueMappings", () => {
  it("allows independent dictionaries and arbitrary text including object keys", () => {
    const maps = excelValueMappings(
      [
        { column: "gender", from: "男", to: "1" },
        { column: "other", from: "男", to: "M" },
        { column: "ignored", from: "男", to: "2" },
        { column: "__proto__", from: "constructor", to: "ok" },
      ],
      ["gender", "other", "__proto__"],
    );
    expect(maps?.gender?.["男"]).toBe("1");
    expect(maps?.other?.["男"]).toBe("M");
    expect(maps?.ignored).toBeUndefined();
    expect(maps?.["__proto__"]?.["constructor"]).toBe("ok");
  });
  it("rejects missing values and duplicate matches", () => {
    const rule = { column: "gender", from: "男", to: "1" };
    expect(excelValueMappings([rule, rule], ["gender"])).toBeNull();
    expect(excelValueMappings([{ ...rule, to: " " }], ["gender"])).toBeNull();
  });
});
