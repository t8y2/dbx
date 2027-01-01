import type { SqlParameterInput } from "@/lib/sql/sqlParameters";

type Parameters = Record<string, SqlParameterInput>;
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;

// A file is data. Never restore raw SQL, and never insert unvalidated text as
// a number. Decimal strings preserve precision across a JSON round trip.
function parameterInput(value: unknown): SqlParameterInput | undefined {
  if (value === null) return { kind: "null", value: "NULL" };
  if (typeof value === "string") return { kind: "string", value };
  if (typeof value === "boolean") return { kind: "boolean", value: String(value) };
  if (typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return { kind: "number", value: String(value) };
  if (typeof value === "object" && value && "number" in value && Object.keys(value).length === 1 && typeof value.number === "string" && numeric.test(value.number)) return { kind: "number", value: value.number };
  return undefined;
}

export function parseParameterJson(text: string, keys: string[]): Parameters | null {
  let source: unknown;
  try {
    // Preserve decimal and exponent literals before JSON.parse can round
    // them to a JS double. Quoted content, including escapes, stays intact.
    const json = text.replace(/^\uFEFF/, "");
    const precise = json.replace(/"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) => (token.startsWith('"') || !/[.eE]/.test(token) ? token : JSON.stringify({ number: token })));
    source = JSON.parse(precise);
  } catch {
    return null;
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const result = new Map<string, SqlParameterInput>();
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const input = parameterInput((source as Record<string, unknown>)[key]);
    if (!input) return null;
    result.set(key, input);
  }
  return result.size ? Object.fromEntries(result) : null;
}

export function serializeParameterJson(values: Parameters, keys: string[]): string {
  const result = new Map<string, unknown>();
  for (const key of keys) {
    const input = values[key];
    if (!input || !Object.prototype.hasOwnProperty.call(values, key)) continue;
    const text = input.value.trim();
    if (input.kind === "null") result.set(key, null);
    else if (input.kind === "number" && numeric.test(text)) result.set(key, { number: text });
    else if (input.kind === "boolean" && /^(true|false|yes|no|1|0|t|f|y|n)$/i.test(text)) result.set(key, /^(true|yes|1|t|y)$/i.test(text));
    else result.set(key, input.value);
  }
  return JSON.stringify(Object.fromEntries(result), null, 2);
}
