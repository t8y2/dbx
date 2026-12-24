import type { QueryResult } from "@/types/database";

export type SundbSequenceTarget = { schema: string; name: string };
export type SundbSequenceDraft = {
  value: string;
  minValue: string;
  maxValue: string;
  increment: string;
  cacheSize: string;
  cycle: boolean;
  comment: string;
};
export type SundbSequence = SundbSequenceDraft & {
  owner: string;
  created: string;
  startValue: string;
  ordered: boolean | undefined;
  canAlter: boolean;
  canComment: boolean;
};
type Result = Pick<QueryResult, "columns" | "rows" | "execution_error">;
type Read = (sql: string) => Promise<Result>;
type ValidationCode = "invalidInteger" | "outOfRange" | "invalidIncrement" | "invalidBounds" | "invalidCacheSize" | "invalidRestartValue" | "invalidStartValue" | "missingSequence" | "invalidMetadata" | "invalidIdentity";
export class SequenceError extends Error {
  constructor(public code: ValidationCode) {
    super(code);
  }
}

function literal(value: string) {
  if (value.includes("\0")) throw new SequenceError("invalidMetadata");
  return "'" + value.replaceAll("'", "''") + "'";
}
function identifier(value: string) {
  if (!value.trim() || value.includes("\0")) throw new SequenceError("invalidIdentity");
  return '"' + value.replaceAll('"', '""') + '"';
}
function integer(text: string) {
  const s = text.trim();
  if (!/^[+-]?\d+$/.test(s)) throw new SequenceError("invalidInteger");
  if (s.length > 21) throw new SequenceError("outOfRange");
  const n = BigInt(s);
  if (BigInt.asIntN(64, n) !== n) throw new SequenceError("outOfRange");
  return n;
}

function single(result: Result) {
  if (result.execution_error) throw new SequenceError("invalidMetadata");
  if (result.rows.length !== 1) throw new SequenceError(result.rows.length ? "invalidMetadata" : "missingSequence");
  const row = new Map(result.columns.map((k, i) => [k.toUpperCase(), result.rows[0][i]]));
  function string(key: string) {
    const value = row.get(key);
    if (typeof value !== "string") throw new SequenceError("invalidMetadata");
    return value;
  }
  function flag(key: string) {
    const v = row.get(key);
    if (v === "Y" || v === true || v === "true") return true;
    if (v === "N" || v === false || v === "false") return false;
    throw new SequenceError("invalidMetadata");
  }
  return { row, string, flag, num: (k: string) => integer(string(k)).toString() };
}

// SunDB SQL manual §8.33 and §9.2. A schema-level ALTER grant alone does not allow comments.
async function permissions(read: Read, schema: string, owned: boolean) {
  if (owned) return { canAlter: true, canComment: true };
  const [db, sc] = await Promise.all([
    read("SELECT PRIVILEGE FROM DICTIONARY_SCHEMA.SESSION_PRIVS WHERE PRIVILEGE = 'ALTER ANY SEQUENCE'").catch(() => null),
    read(`SELECT PRIVILEGE FROM DICTIONARY_SCHEMA.ALL_SCHEMA_PRIVS_RECD WHERE SCHEMA_NAME = ${literal(schema)} AND PRIVILEGE IN ('CONTROL SCHEMA','ALTER SEQUENCE')`).catch(() => null),
  ]);
  const canComment = !!db?.rows.some((r) => r[0] === "ALTER ANY SEQUENCE") || !!sc?.rows.some((r) => r[0] === "CONTROL SCHEMA");
  return { canComment, canAlter: canComment || !!sc?.rows.some((r) => r[0] === "ALTER SEQUENCE") };
}

export async function loadSundbSequence(target: SundbSequenceTarget, read: Read): Promise<SundbSequence> {
  const { schema, name } = target;
  const where = `WHERE SEQUENCE_SCHEMA = ${literal(schema)} AND SEQUENCE_NAME = ${literal(name)}`;
  // Cast before RPC. A JDBC NUMBER sent as a JSON number can round MAX_VALUE or a restart position.
  const common = "SEQUENCE_SCHEMA, SEQUENCE_NAME, SEQUENCE_OWNER, CURRENT_USER AS DBX_USER, COMMENTS, CAST(CACHE_SIZE AS VARCHAR(32)) AS CACHE_SIZE";
  const definition = await read(`SELECT ${common}, CAST(START_VALUE AS VARCHAR(32)) AS START_VALUE,
    CAST(MINIMUM_VALUE AS VARCHAR(32)) AS MIN_VALUE, CAST(MAXIMUM_VALUE AS VARCHAR(32)) AS MAX_VALUE,
    CAST("INCREMENT" AS VARCHAR(32)) AS INCREMENT_BY, CYCLE_OPTION, CAST(CREATED_TIME AS VARCHAR(48)) AS CREATED_TIME
    FROM INFORMATION_SCHEMA.SEQUENCES ${where}`).catch(() => null);
  let dictionary: Result | undefined;
  let lastError: unknown;
  for (const view of ["DICTIONARY_SCHEMA.ALL_SEQUENCES", "USER_SEQUENCES"]) {
    try {
      const result = await read(`SELECT ${common}, CAST(LAST_NUMBER AS VARCHAR(32)) AS LAST_NUMBER,
        CAST(MIN_VALUE AS VARCHAR(32)) AS MIN_VALUE, CAST(MAX_VALUE AS VARCHAR(32)) AS MAX_VALUE,
        CAST(INCREMENT_BY AS VARCHAR(32)) AS INCREMENT_BY, CYCLE_FLAG, ORDER_FLAG
        FROM ${view} ${where}`);
      if (result.rows.length) {
        dictionary = result;
        break;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!dictionary && !definition?.rows.length) throw lastError ?? new SequenceError("missingSequence");
  const info = definition?.rows.length ? single(definition) : undefined;
  const data = dictionary ? single(dictionary) : info!;
  for (const r of [data, info]) {
    if (r && (r.string("SEQUENCE_SCHEMA") !== schema || r.string("SEQUENCE_NAME") !== name || r.string("SEQUENCE_OWNER") !== data.string("SEQUENCE_OWNER"))) throw new SequenceError("invalidIdentity");
  }
  const cache = data.row.get("CACHE_SIZE") == null ? "1" : data.num("CACHE_SIZE");
  const owner = data.string("SEQUENCE_OWNER");
  const grants = await permissions(read, schema, !!owner && owner === data.string("DBX_USER"));
  return {
    owner,
    ...grants,
    created: info?.string("CREATED_TIME") ?? "",
    startValue: info?.num("START_VALUE") ?? "",
    value: data.row.get("LAST_NUMBER") == null ? "" : data.num("LAST_NUMBER"),
    increment: data.num("INCREMENT_BY"),
    minValue: data.num("MIN_VALUE"),
    maxValue: data.num("MAX_VALUE"),
    cacheSize: cache === "0" ? "1" : cache,
    cycle: data.flag(dictionary ? "CYCLE_FLAG" : "CYCLE_OPTION"),
    ordered: data.row.get("ORDER_FLAG") == null ? undefined : data.flag("ORDER_FLAG"),
    comment: data.row.get("COMMENTS") == null ? "" : data.string("COMMENTS"),
  };
}

export function sequenceDraft({ value, minValue, maxValue, increment, cacheSize, cycle, comment }: SundbSequenceDraft): SundbSequenceDraft {
  return { value, minValue, maxValue, increment, cacheSize, cycle, comment };
}

export function sameSundbDefinition(a: SundbSequence, b: SundbSequence) {
  // Ordinary sequence consumption is not a definition change.
  return (Object.keys(a) as (keyof SundbSequence)[]).every((key) => key === "value" || a[key] === b[key]);
}

export function hasRestartEdit(original: string, input: string) {
  if (input === original) return false;
  try {
    return integer(input).toString() !== original;
  } catch {
    return true;
  }
}

export function sundbChanges(target: SundbSequenceTarget, base: SundbSequence, draft: SundbSequenceDraft) {
  const qualified = identifier(target.schema) + "." + identifier(target.name);
  const clauses: string[] = [];
  const min = integer(draft.minValue),
    max = integer(draft.maxValue),
    step = integer(draft.increment),
    cache = integer(draft.cacheSize);
  const size = step < 0n ? -step : step;
  const restart = hasRestartEdit(base.value, draft.value);
  if (min >= max) throw new SequenceError("invalidBounds");
  if (base.startValue && (integer(base.startValue) < min || integer(base.startValue) > max)) throw new SequenceError("invalidStartValue");
  if (!size || size >= max - min) throw new SequenceError("invalidIncrement");
  if (cache < 1n || cache > 2147483647n || (draft.cycle && cache > 1n && cache >= (max - min + size - 1n) / size)) throw new SequenceError("invalidCacheSize");
  if (restart) {
    const position = integer(draft.value);
    if (!base.value || position < min || position > max) throw new SequenceError("invalidRestartValue");
    clauses.push("RESTART WITH " + position);
  }
  if (step !== integer(base.increment)) clauses.push("INCREMENT BY " + step);
  if (min !== integer(base.minValue)) clauses.push("MINVALUE " + min);
  if (max !== integer(base.maxValue)) clauses.push("MAXVALUE " + max);
  if (draft.cycle !== base.cycle) clauses.push(draft.cycle ? "CYCLE" : "NO CYCLE");
  if (cache !== integer(base.cacheSize)) clauses.push(cache === 1n ? "NO CACHE" : "CACHE " + cache);
  if ((clauses.length && !base.canAlter) || (draft.comment !== base.comment && !base.canComment)) throw new SequenceError("invalidMetadata");
  const statements: string[] = [];
  if (clauses.length) statements.push(`ALTER SEQUENCE ${qualified}\n  ${clauses.join("\n  ")}`);
  if (draft.comment !== base.comment) statements.push(`COMMENT ON SEQUENCE ${qualified} IS ${literal(draft.comment)}`);
  return { restart, statements, sql: statements.map((s) => s + ";").join("\n") };
}
