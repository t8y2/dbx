/**
 * The table toolbar takes a list of identifiers or an aggregate list, never
 * an arbitrary SQL fragment. Re-quote exact metadata names, including commas
 * and escaped backticks. Do not pass user input to the server as SQL text.
 */
export function mysqlTableProjection(input: string, columns: readonly string[]) {
  return parseProjection(input, (name) => (columns.includes(name) ? name : columns.find((c) => c.toLowerCase() === name.toLowerCase())));
}

function parseProjection(input: string, resolveName: (name: string) => string | undefined) {
  const text = input.trim();
  if (!text || text === "*") return { sql: "", aggregate: false };
  const token = /\s*(?:(count|sum|avg|min|max)\s*\(\s*(\*|1|`(?:[^`]|\x60\x60)+`|[\p{L}\p{N}_$]+)\s*\)|(`(?:[^`]|\x60\x60)+`|[\p{L}\p{N}_$]+))\s*(,|$)/iuy;
  const result: string[] = [];
  const seen = new Set<string>();
  let aggregate: boolean | undefined;
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match || (match[4] && token.lastIndex === text.length)) return null;
    const fn = match[1]?.toUpperCase();
    if (aggregate !== undefined && aggregate !== !!fn) return null;
    aggregate = !!fn;
    const field = match[2] ?? match[3];
    const name = field.startsWith("`") ? field.slice(1, -1).replaceAll("``", "`") : field;
    const resolved = resolveName(name);
    const operand = fn === "COUNT" && (field === "*" || field === "1") ? field : resolved ? "`" + resolved.replaceAll("`", "``") + "`" : undefined;
    if (!operand) return null;
    const item = fn ? fn + "(" + operand + ")" : operand;
    if (seen.has(item)) return null;
    seen.add(item);
    result.push(item);
  }
  return { sql: result.join(", "), aggregate: !!aggregate };
}

// During restore only the result labels may be available. Classify using the
// grammar alone. Executing SQL still requires the metadata-aware entry above.
export function isAggregateTableProjection(input: string | undefined) {
  return !!input && parseProjection(input, (name) => name)?.aggregate === true;
}
