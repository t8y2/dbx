import { describe, expect, it } from "vitest";
import { generateJsonModel } from "./jsonModel";

describe("JSON models", () => {
  it("merges all root samples and array members, including nullable fields and missing keys", () => {
    const source = JSON.stringify([
      { id: 1, profile: null, items: [{ name: "a" }, null] },
      { id: 2.5, profile: { verified: true }, items: [{ name: "b", qty: 1 }] },
    ]);
    const { code, error } = generateJsonModel(source, "order_line", "typescript");
    expect(error).toBeUndefined();
    expect(code).toContain("export interface OrderLine {");
    expect(code).toContain("id: number;");
    expect(code).toContain("profile: Profile | null;");
    expect(code).toContain("verified: boolean;");
    expect(code).toContain("items: Array<ItemsItem | null>;");
    expect(code).toContain("qty?: number;");
    expect(code).toContain("name: string;");
    expect(code).not.toContain("name?:");
  });

  it("retains unusual JSON keys and does not embed sample values", () => {
    const source = '{"__proto__": true, "a-b": "secret", "a b": 1, "a\\\\b\\n\\"": 42,"class":false,"123":1,"中文":1}';
    const ts = generateJsonModel(source, "Sample", "typescript").code;
    expect(ts).toContain("__proto__: boolean;");
    expect(ts).toContain('"a-b": string;');
    expect(ts).toContain('"a\\\\b\\n\\"": number;');
    const java = generateJsonModel(source, "Sample", "java").code;
    expect(java).toContain('@com.fasterxml.jackson.annotation.JsonProperty("a-b")');
    expect(java).toContain("public String aB;");
    expect(java).toContain("public Long aB2;");
    expect(java).not.toContain("Boolean class;");
    expect(java).not.toContain("secret");
    const py = generateJsonModel(source, "Sample", "pydantic").code;
    expect(py).toContain('alias="中文"');
    expect(py).toContain('alias="class"');
    expect(py).toContain("a_b2: int");
  });

  it("resolves name collisions and emits typed nested containers for Java and Python", () => {
    const source = '{"user":{"valid":true},"user!":{"total":3.14},"list":[[1,null],[2]],"string":{"id":1}}';
    const java = generateJsonModel(source, "User", "java").code;
    expect(java).toContain("public class User {");
    expect(java).toContain("public static class User2 {");
    expect(java).toContain("public static class User3 {");
    expect(java).not.toContain("class String {");
    expect(java).toContain("public java.math.BigDecimal total;");
    expect(java).toContain("java.util.List<java.util.List<Long>>");
    const py = generateJsonModel(source, "User", "pydantic").code;
    expect(py.indexOf("class User2(")).toBeLessThan(py.indexOf("class User("));
    expect(py).toContain("list[list[int | None]]");
  });

  it("avoids guessing field types from null, inconsistent types, or empty arrays", () => {
    const result = generateJsonModel('{"mixed":[1,"x"],"empty":[],"unknown":null}', "Root", "typescript");
    expect(result.approximate).toBe(true);
    expect(result.code).toContain("mixed: Array<unknown>;");
    expect(result.code).toContain("empty: Array<unknown>;");
    expect(result.code).toContain("unknown: unknown;");
  });

  it("keeps Pydantic methods usable and does not coerce unsafe integers into floats", () => {
    const source = '{"schema_json": true, "parse_file": 1, "large": 9999999999999999999999999999999999999}';
    const result = generateJsonModel(source, "Root", "pydantic");
    expect(result.code).toContain('field_schema_json: bool = Field(alias="schema_json")');
    expect(result.code).toContain('field_parse_file: int = Field(alias="parse_file")');
    expect(result.code).toContain("large: Any");
    expect(result.approximate).toBe(true);
    expect(generateJsonModel(source, "Root", "java").code).toContain("java.math.BigDecimal large;");
    expect(generateJsonModel(source, "Root", "typescript").approximate).toBe(true);
  });

  it("avoids shadowing Pydantic metaclass methods even when their prefixed names are taken", () => {
    const source = '{"field_mro": 1, "mro": true, "register": "x", "field_register": 2}';
    const { code } = generateJsonModel(source, "Root", "pydantic");
    expect(code).toContain("field_mro: int");
    expect(code).toContain('field_mro2: bool = Field(alias="mro")');
    expect(code).toContain('field_register: str = Field(alias="register")');
    expect(code).toContain('field_register2: int = Field(alias="field_register")');
  });

  it("rejects isolated UTF-16 surrogates that cannot be encoded as field aliases", () => {
    for (const source of ['{"\\ud800": 1}', '{"nested":{"x\\udfff":2}}']) expect(generateJsonModel(source, "Root", "pydantic")).toMatchObject({ code: "", error: "invalid" });
    expect(generateJsonModel('{"\\ud83d\\ude00":1}', "Root", "pydantic").code).toContain('alias="😀"');
  });

  it("reports empty property names only for Jackson, including inside nested arrays", () => {
    const source = '{"items":[{"":1,"generatedModel":2}]}';
    expect(generateJsonModel(source, "Sample", "java")).toMatchObject({ code: "", error: "emptyJavaKey" });
    expect(generateJsonModel(source, "Sample", "typescript").code).toContain('"": number;');
    expect(generateJsonModel(source, "Sample", "pydantic").code).toContain('alias=""');
    expect(generateJsonModel('{" ":1}', "Sample", "java").code).toContain('JsonProperty(" ")');
  });

  it.each([
    ['{"id":}', "invalid"],
    ["null", "root"],
    ["[]", "root"],
    ["[{}, 2]", "root"],
    ['"str"', "root"],
    ["42", "root"],
    ['{"nested":' + "[".repeat(60) + "1" + "]".repeat(60) + "}", "limit"],
  ])("rejects %s without producing code", (source, error) => {
    expect(generateJsonModel(source, "Sample", "typescript")).toMatchObject({ code: "", error });
  });

  it("bounds both output expansion and pasted data", () => {
    expect(generateJsonModel(JSON.stringify(Object.fromEntries(Array.from({ length: 3000 }, (_, n) => [n, true]))), "Sample", "java").error).toBe("limit");
    expect(generateJsonModel(" ".repeat(1100000), "Sample", "pydantic").error).toBe("limit");
  });
});
