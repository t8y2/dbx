import { it, expect, vi } from "vitest";
import { validColumnRuleTemplate } from "@/lib/dataGrid/columnFormatRules";
import { applyColumnFormatter, resolveColumnFormatter } from "@/lib/dataGrid/columnFormatter";
const template = '@rules {"map":{"001":"one","OK":"yes","OK1":"exact"},"prefix":{"O":"short","OK":"long ${lower}"},"else":"? ${value}"}';
it("reuses exact mappings, longest prefix then fallback without evaluating data", () => {
  expect(validColumnRuleTemplate(template)).toBe(true);
  const saved = resolveColumnFormatter({ kind: "custom-ref", formatterId: "r" }, { r: { id: "r", name: "sample", template } });
  for (const [raw, expected] of [
    ["001", "one"],
    ["OK1", "exact"],
    ["OK2", "long ok2"],
    ["constructor", "? constructor"],
    ["${upper}$&", "? ${upper}$&"],
  ] as const)
    expect(applyColumnFormatter(raw, saved)).toBe(expected);
});
it("retains legacy formatters, rejects incomplete or malformed rules and falls back to raw values", () => {
  expect(validColumnRuleTemplate("id=${value}")).toBe(true);
  expect(applyColumnFormatter("abc", { kind: "custom-template", template: "id=${upper}" })).toBe("id=ABC");
  for (const value of ["@rules {", "@rules []", '@rules {"map":{"n":1}}', '@rules {"expr":"foo"}', template + " ".repeat(501)]) {
    expect(validColumnRuleTemplate(value)).toBe(false);
    expect(applyColumnFormatter("abc", { kind: "custom-template", template: value })).toBe("abc");
  }
});

it("shares the validation and render cache for malformed imported rules", () => {
  const spy = vi.spyOn(JSON, "parse");
  try {
    const malformed = "@rules {invalid-import";
    expect(validColumnRuleTemplate(malformed)).toBe(false);
    for (const cell of ["a", "b"]) expect(applyColumnFormatter(cell, { kind: "custom-template", template: "  " + malformed })).toBe(cell);
    expect(spy.mock.calls.filter(([input]) => input === "{invalid-import")).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});
it("normalizes the rule marker without stripping legacy template whitespace", () => {
  const format = (value: string) => applyColumnFormatter("001", { kind: "custom-template", template: value });
  expect(format("   " + template + "  ")).toBe("one");
  expect(format("  @rules  ")).toBe("001");
  expect(format("  id=${value}  ")).toBe("  id=001  ");
});
