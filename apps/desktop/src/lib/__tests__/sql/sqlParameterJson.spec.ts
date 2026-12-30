import { expect, it } from "vitest";
import { parseParameterJson, serializeParameterJson } from "@/lib/sql/sqlParameterJson";
import { substituteSqlParameters } from "@/lib/sql/sqlParameters";

it("round trips the current parameters, preserving exact numbers and treating raw SQL as text", () => {
  const keys = ["id", "name", "flag", "note", "expr"];
  const text = serializeParameterJson(
    {
      id: { kind: "number", value: "12345678901234567890.123" },
      name: { kind: "string", value: " O'Reilly " },
      flag: { kind: "boolean", value: "true" },
      note: { kind: "null", value: "" },
      expr: { kind: "raw", value: "now()" },
      old: { kind: "string", value: "omitted" },
    },
    keys,
  );
  expect(JSON.parse(text)).not.toHaveProperty("old");
  const values = parseParameterJson(text, keys)!;
  expect(substituteSqlParameters("SELECT :id, :name, :flag, :note, :expr", values)).toBe("SELECT 12345678901234567890.123, ' O''Reilly ', TRUE, NULL, 'now()'");
});

it("accepts plain JSON, skipping unknown keys and leaving missing values untouched", () => {
  expect(parseParameterJson('\uFEFF{"id":42,"other":1}', ["id", "name"])).toEqual({ id: { kind: "number", value: "42" } });
});

it.each(["bad", "[]", "null", '{"unknown":42}', '{"a":1,"b":{"kind":"raw","value":"other"}}', '{"a":1,"b":{"number":"1,2"}}', '{"a":1,"b":9007199254740993}'])("rejects an invalid or unrelated input as a whole: %s", (json) => {
  expect(parseParameterJson(json, ["a", "b"])).toBeNull();
});

it("keeps external JSON decimals exact without interpreting digits in strings", () => {
  const text = String.raw`{"id":12345678901234567.0012300,"name":"x\"4.25e-1","ratio":1.66e-40}`;
  expect(parseParameterJson(text, ["id", "name", "ratio"])).toEqual({
    id: { kind: "number", value: "12345678901234567.0012300" },
    ratio: { kind: "number", value: "1.66e-40" },
    name: { kind: "string", value: 'x"4.25e-1' },
  });
});
