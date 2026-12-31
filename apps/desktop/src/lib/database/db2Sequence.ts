export interface Db2Sequence {
  name: string;
  dataType: string;
  precision: number;
  minValue: string;
  maxValue: string;
  increment: string;
  cycle: boolean;
}

export function db2SequenceQuery(schema: string) {
  return `SELECT SEQNAME, CAST(MINVALUE AS VARCHAR(34)), CAST(MAXVALUE AS VARCHAR(34)), CAST(INCREMENT AS VARCHAR(34)), CYCLE, s.PRECISION, t.TYPENAME
FROM SYSCAT.SEQUENCES s
LEFT JOIN SYSCAT.DATATYPES t ON t.TYPEID = COALESCE(NULLIF(s.SOURCETYPEID, 0), s.DATATYPEID)
WHERE SEQSCHEMA = '${schema.replaceAll("'", "''")}' AND SEQTYPE = 'S' ORDER BY SEQNAME`;
}

const bigintMax = 9223372036854775807n;

function bounds({ dataType, precision }: Db2Sequence): readonly [bigint, bigint] | undefined {
  switch (dataType) {
    case "SMALLINT":
      return [-32768n, 32767n];
    case "INTEGER":
      return [-2147483648n, 2147483647n];
    case "BIGINT":
      return [-bigintMax - 1n, bigintMax];
    case "DECIMAL":
      if (Number.isInteger(precision) && precision >= 1 && precision <= 31) {
        const max = 10n ** BigInt(precision) - 1n;
        return [-max, max];
      }
  }
}

function identifier(value: string) {
  return '"' + value.replaceAll('"', '""') + '"';
}

export function db2SequenceChange(schema: string, base: Db2Sequence, draft: Db2Sequence) {
  if (!schema.trim() || !base.name.trim() || schema.includes("\0") || base.name.includes("\0") || base.name !== draft.name) return { error: "invalidIdentity" };
  const range = bounds(base);
  if (!range) return { error: "invalidMetadata" };
  const changes: string[] = [];
  for (const key of ["increment", "minValue", "maxValue"] as const) {
    const value = draft[key].trim();
    if (!/^[+-]?\d{1,31}$/.test(value) || !/^[+-]?\d{1,31}$/.test(base[key].trim())) return { error: "invalidInteger" };
    const integer = BigInt(value);
    if (key === "increment" && (integer === 0n || integer < -bigintMax - 1n || integer > bigintMax)) return { error: "invalidIncrement" };
    if (integer < range[0] || integer > range[1]) return { error: "invalidInteger" };
    if (integer === BigInt(base[key])) continue;
    const clause = key === "increment" ? "INCREMENT BY" : key.toUpperCase();
    changes.push(clause + " " + BigInt(value).toString());
  }
  if (BigInt(draft.minValue) >= BigInt(draft.maxValue)) return { error: "invalidBounds" };
  if (base.cycle !== draft.cycle) changes.push(draft.cycle ? "CYCLE" : "NO CYCLE");
  return { sql: changes.length ? `ALTER SEQUENCE ${identifier(schema)}.${identifier(base.name)}\n  ${changes.join("\n  ")};` : "" };
}
