export interface Db2Sequence {
  name: string;
  minValue: string;
  maxValue: string;
  increment: string;
  cycle: boolean;
}

export function db2SequenceQuery(schema: string) {
  return `SELECT SEQNAME, CAST(MINVALUE AS VARCHAR(34)), CAST(MAXVALUE AS VARCHAR(34)), CAST(INCREMENT AS VARCHAR(34)), CYCLE
FROM SYSCAT.SEQUENCES WHERE SEQSCHEMA = '${schema.replaceAll("'", "''")}' AND SEQTYPE = 'S' ORDER BY SEQNAME`;
}

function identifier(value: string) {
  return '"' + value.replaceAll('"', '""') + '"';
}

export function db2SequenceChange(schema: string, base: Db2Sequence, draft: Db2Sequence) {
  if (!schema.trim() || !base.name.trim() || schema.includes("\0") || base.name.includes("\0") || base.name !== draft.name) return { error: "invalidIdentity" };
  const changes: string[] = [];
  for (const key of ["increment", "minValue", "maxValue"] as const) {
    const value = draft[key].trim();
    if (!/^[+-]?\d{1,31}$/.test(value) || !/^[+-]?\d{1,31}$/.test(base[key].trim())) return { error: "invalidInteger" };
    if (BigInt(value) === BigInt(base[key])) continue;
    if (key === "increment" && BigInt(value) === 0n) return { error: "invalidIncrement" };
    const clause = key === "increment" ? "INCREMENT BY" : key.toUpperCase();
    changes.push(clause + " " + BigInt(value).toString());
  }
  if (BigInt(draft.minValue) > BigInt(draft.maxValue)) return { error: "invalidBounds" };
  if (base.cycle !== draft.cycle) changes.push(draft.cycle ? "CYCLE" : "NO CYCLE");
  return { sql: changes.length ? `ALTER SEQUENCE ${identifier(schema)}.${identifier(base.name)}\n  ${changes.join("\n  ")};` : "" };
}
