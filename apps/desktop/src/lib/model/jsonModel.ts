import type { ModelFormatId } from "./modelRendererRegistry";
import { camelCase, pascalCase, safeIdentifier, snakeCase } from "./modelShape";

export const JSON_MODEL_FORMATS = ["java", "typescript", "pydantic"] as const satisfies readonly ModelFormatId[];
export type JsonModelFormat = (typeof JSON_MODEL_FORMATS)[number];

interface JsonModelResult {
  code: string;
  error?: "invalid" | "root" | "limit" | "emptyJavaKey";
  approximate?: boolean;
}

const scalarTypes = {
  java: { string: "String", integer: "Long", number: "java.math.BigDecimal", boolean: "Boolean", unknown: "Object" },
  typescript: { string: "string", integer: "number", number: "number", boolean: "boolean", unknown: "unknown" },
  pydantic: { string: "str", integer: "int", number: "float", boolean: "bool", unknown: "Any" },
};

const pythonReserved = new Set("and or not del elif raise except list dict str float bytes json schema schema_json copy validate parse_raw parse_obj parse_file from_orm construct update_forward_refs mro register".split(" "));

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// JSON names can collide after case folding and punctuation removal. Keep
// aliases tied to the source key even if another key already took its name.
function uniqueNames(reserved: string[] = []) {
  const used = new Set(reserved);
  const suffix = new Map<string, number>();
  return (base: string) => {
    let name = base;
    let index = suffix.get(base) ?? 1;
    while (used.has(name)) name = base + ++index;
    suffix.set(base, index);
    used.add(name);
    return name;
  };
}

function fieldDeclaration(format: JsonModelFormat, key: string, type: string, optional: boolean, unique: (base: string) => string): string {
  const quoted = JSON.stringify(key)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  if (format === "typescript") {
    const name = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : quoted;
    return "  " + name + (optional ? "?" : "") + ": " + type + ";";
  }
  if (format === "java") {
    const id = safeIdentifier(camelCase(key));
    const name = unique(id === "strictfp" ? "strictfp_field" : id);
    const alias = name !== key ? "    @com.fasterxml.jackson.annotation.JsonProperty(" + quoted + ")\n" : "";
    return alias + "    public " + type + " " + name + ";";
  }
  const id = safeIdentifier(snakeCase(key));
  const name = unique(pythonReserved.has(id) || id.startsWith("model_") ? "field_" + id : id);
  const defaultValue = optional ? " = None" : "";
  const alias = name !== key ? " = Field(" + (optional ? "default=None, " : "") + "alias=" + quoted + ")" : defaultValue;
  return "    " + name + ": " + type + alias;
}

function renderModel(format: JsonModelFormat, name: string, fields: string[], nested: boolean): string {
  if (format === "pydantic") return ["class " + name + "(BaseModel):", ...(fields.length ? fields : ["    pass"])].join("\n");
  const header = format === "typescript" ? "export interface " : nested ? "public static class " : "public class ";
  return [header + name + " {", ...fields, "}"].join("\n");
}

function parseModelSample(text: string, format: JsonModelFormat): unknown {
  // Validate the original JSON before substituting any tokens. TypeScript
  // uses the same type for integers and decimals.
  const parsed: unknown = JSON.parse(text);
  if (format === "typescript" || !/\d[.eE]/.test(text)) return parsed;

  // Inference only needs the numeric category. Use a representable fraction
  // when a decimal or exponent rounds to an integer, including underflow.
  // Consume quoted strings whole so keys and string values stay untouched.
  const sample = text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => {
    if (token.startsWith('"') || !/[.eE]/.test(token)) return token;
    return Number.isSafeInteger(Number(token)) ? "0.5" : token;
  });
  return sample === text ? parsed : JSON.parse(sample);
}

// Unlike a database table, a JSON model may contain other models or lists.
// Group samples by key rather than inferring from the first row. Missing and
// explicit null are distinct for TypeScript and Pydantic.
export function generateJsonModel(text: string, className: string, format: JsonModelFormat): JsonModelResult {
  if (text.length > 512 * 1024 || className.length > 128) return { code: "", error: "limit" };
  let input: unknown;
  try {
    input = parseModelSample(text, format);
  } catch {
    return { code: "", error: "invalid" };
  }
  const rows: unknown[] = Array.isArray(input) ? input : [input];
  if (!rows.length || !rows.every(isObject)) return { code: "", error: "root" };
  const classes = uniqueNames(["String", "Boolean", "Object", "Long", "Array", "Any", "BaseModel", "Field", "None", "True", "False"]);
  const models: string[] = [];
  const types = scalarTypes[format];
  let count = 0;
  let approximate = false;
  const limit = new Error("JSON model complexity limit");
  const invalid = new Error("Invalid JSON field name");
  const emptyJavaKey = new Error("Jackson requires a nonempty property name");

  function infer(values: unknown[], suggestedName: string, depth: number, optional = false): string {
    if (depth > 32) throw limit;
    const samples = values.filter((value) => value !== null);
    const nullable = samples.length !== values.length;
    let type: string;
    if (samples.length && samples.every(isObject)) {
      const name = classes(safeIdentifier(pascalCase(suggestedName), "Model"));
      const columns = new Map<string, unknown[]>();
      for (const sample of samples) {
        for (const [key, value] of Object.entries(sample)) {
          const column = columns.get(key);
          if (column) column.push(value);
          else {
            if (++count > 1024 || key.length > 256) throw limit;
            // Jackson's @JsonProperty("") uses the Java field name instead.
            if (format === "java" && !key) throw emptyJavaKey;
            // JSON.parse accepts unpaired surrogates, which Pydantic cannot encode.
            if (/[\uD800-\uDFFF]/u.test(key)) throw invalid;
            columns.set(key, [value]);
          }
        }
      }
      const unique = uniqueNames();
      const fields = Array.from(columns, ([key, items]) => {
        const missing = items.length < samples.length;
        return fieldDeclaration(format, key, infer(items, key, depth + 1, missing), missing, unique);
      });
      // Keep Java DTOs in a single compilable file. Nested models are
      // siblings under the root, so they can refer to one another by name.
      if (format === "java" && depth === 0) {
        for (const model of models)
          fields.push(
            "",
            model.replace(/^./gm, (character) => "    " + character),
          );
        models.length = 0;
      }
      models.push(renderModel(format, name, fields, depth > 0));
      type = name;
    } else if (samples.length && samples.every(Array.isArray)) {
      const item = infer(samples.flat(), suggestedName + "Item", depth + 1);
      type = format === "java" ? "java.util.List<" + item + ">" : format === "typescript" ? "Array<" + item + ">" : "list[" + item + "]";
    } else if (samples.length && samples.every((value) => typeof value === "boolean")) type = types.boolean;
    else if (samples.length && samples.every((value) => typeof value === "string")) type = types.string;
    // A large JSON integer may have rounded during parsing. Avoid generating
    // a lossy Python float or TypeScript number for these samples.
    else if (samples.length && samples.every((value) => typeof value === "number" && Number.isFinite(value) && (format === "java" || Math.abs(value) <= Number.MAX_SAFE_INTEGER))) type = samples.every(Number.isSafeInteger) ? types.integer : types.number;
    else {
      approximate = true;
      return types.unknown;
    }
    if (format === "typescript" && nullable) return type + " | null";
    if (format === "pydantic" && (nullable || optional)) return type + " | None";
    return type;
  }

  try {
    infer(rows, className.trim() || "Root", 0);
  } catch (reason) {
    if (reason === limit) return { code: "", error: "limit" };
    if (reason === invalid) return { code: "", error: "invalid" };
    if (reason === emptyJavaKey) return { code: "", error: "emptyJavaKey" };
    throw reason;
  }
  const code = format === "pydantic" ? "from typing import Any\nfrom pydantic import BaseModel, Field\n\n\n" + models.join("\n\n\n") : models.reverse().join("\n\n");
  return { code, approximate };
}
