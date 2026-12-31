import * as api from "@/lib/backend/api";
import { oraclePackageMemberEntries, type OraclePackageMemberEntry } from "@/lib/sql/oraclePackageMembers";
import { readOracleAlternativeQuoteEnd } from "@/lib/sql/sqlRisk";
import type { DatabaseType, QueryResult, RoutineParameterMetadata } from "@/types/database";
import type { RoutineParameter, RoutineParameterMode } from "@/lib/table/routineExecutionSql";

export interface LoadRoutineParametersOptions {
  connectionId: string;
  database: string;
  databaseType?: DatabaseType;
  schema?: string;
  routineName: string;
  routineSignature?: string;
}

async function queryRoutineParameters(target: Pick<LoadRoutineParametersOptions, "connectionId" | "database" | "schema" | "databaseType">, sql: string, maxRows: number): Promise<QueryResult> {
  const execute = (query: string) => api.executeQuery(target.connectionId, target.database, query, target.schema, undefined, { maxRows, pageSize: maxRows });
  try {
    return await execute(sql);
  } catch (error) {
    // Older Oracle dictionaries do not expose ALL_ARGUMENTS.DEFAULTED.
    // Keep the result shape, but never advertise an unconfirmed default.
    const message = error instanceof Error ? error.message : String(error);
    if (target.databaseType !== "oracle" || !/\bORA-00904:\s*(?:(?:"A"|A)\.)?(?:"DEFAULTED"|DEFAULTED)\s*:/i.test(message)) throw error;
    return execute(sql.replace(/(?:a\.)?DEFAULTED AS "has_default"/, 'NULL AS "has_default"'));
  }
}

export async function loadRoutineParameters(options: LoadRoutineParametersOptions): Promise<RoutineParameter[]> {
  if (options.databaseType === "xugu") {
    const source = await api.getObjectSource(options.connectionId, options.database, options.schema || options.database, options.routineName, "PROCEDURE");
    return xuguRoutineMetadataFromDefinition(source.source).parameters;
  }
  if (options.databaseType === "gaussdb" || options.databaseType === "opengauss") {
    return loadGaussRoutineParameters(options);
  }
  const sql = routineParametersQuery(options);
  if (!sql) return [];
  const result = await queryRoutineParameters(options, sql, 200);
  if (options.databaseType === "dameng" && result.execution_error) {
    throw new Error(result.error?.detail || String(result.rows[0]?.[0] ?? "Procedure parameter lookup failed"));
  }
  if (options.databaseType === "dameng" && !result.rows.length) {
    // 达梦字典可能没有参数行，按当前模式读取声明，避免把有参过程当成无参过程。
    const source = await api.getObjectSource(options.connectionId, options.database, options.schema || options.database, options.routineName, "PROCEDURE");
    const jdbc = jdbcRoutineMetadata(source.routine_parameters);
    if (jdbc?.parameters.length) return jdbc.parameters;
    const metadata = routineDeclarationMetadata(source.source, "dameng");
    if (metadata.kind !== "PROCEDURE") throw new SyntaxError("Invalid Dameng procedure declaration");
    return metadata.parameters;
  }
  return routineParametersFromResult(result, options.databaseType);
}

type GaussRoutineSignatureFormatter = "pg_get_function_identity_arguments" | "pg_get_function_arguments";

function gaussSqlLiteral(value: string): string {
  return `E${quoteSqlLiteral(value.replaceAll("\\", "\\\\"))}`;
}

async function loadGaussRoutineParameters(options: LoadRoutineParametersOptions): Promise<RoutineParameter[]> {
  const execute = async (formatter: GaussRoutineSignatureFormatter) => {
    const result = await api.executeQuery(options.connectionId, options.database, gaussRoutineParametersQuery(options, formatter), options.schema, undefined, { maxRows: 1024, pageSize: 1024 });
    if (result.execution_error) {
      throw new Error(result.error?.detail || String(result.rows[0]?.[0] ?? "Procedure parameter lookup failed"));
    }
    return result;
  };

  let result: QueryResult;
  try {
    result = await execute("pg_get_function_identity_arguments");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/pg_get_function_identity_arguments/i.test(message) || !/(?:does not exist|undefined function)/i.test(message)) throw error;
    result = await execute("pg_get_function_arguments");
  }
  if (Number(result.rows[0]?.[5]) !== 1) throw new Error("Could not identify the selected procedure signature");
  const rows = result.rows.filter((row) => row[1] != null);
  return routineParametersFromResult({ ...result, rows }, options.databaseType).map((parameter, index) => (rows[index][0] ? parameter : { ...parameter, isUnnamed: true }));
}

function gaussRoutineParametersQuery(options: Pick<LoadRoutineParametersOptions, "databaseType" | "schema" | "routineName" | "routineSignature">, formatter: GaussRoutineSignatureFormatter): string {
  const schema = options.schema || "public";
  const signatureExpression = `pg_catalog.${formatter}(p.oid)`;
  const signatureFilter = options.routineSignature === undefined ? "" : options.routineSignature === "" ? `AND length(${signatureExpression}) = 0` : `AND ${signatureExpression} = ${gaussSqlLiteral(options.routineSignature)}`;
  return `
WITH routines AS (
  SELECT p.proargnames, p.proargmodes, p.proallargtypes, p.proargtypes,
         p.pronargs, p.pronargdefaults,
         COALESCE(array_length(p.proallargtypes, 1), p.pronargs::integer) AS arg_count,
         COUNT(*) OVER () AS signature_count
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = ${gaussSqlLiteral(schema)}
    AND p.proname = ${gaussSqlLiteral(options.routineName)}
    AND (pg_catalog.row_to_json(p)->>'prokind' = 'p' OR pg_catalog.row_to_json(p)->>'prosp' = 'true')
    AND COALESCE(pg_catalog.row_to_json(p)->>'propackageid', '0') = '0'
    ${signatureFilter}
), args AS (
  SELECT routines.*, pg_catalog.generate_series(1, greatest(arg_count, 1)) AS ordinal
  FROM routines
), expanded AS (
  SELECT
    g.proargnames[g.ordinal] AS name,
    pg_catalog.format_type(COALESCE(g.proallargtypes[g.ordinal], g.proargtypes[g.ordinal - 1]), NULL) AS data_type,
    COALESCE(g.proargmodes[g.ordinal], 'i') AS mode,
    g.ordinal,
    g.pronargs,
    g.pronargdefaults,
    g.signature_count,
    SUM(CASE WHEN COALESCE(g.proargmodes[g.ordinal], 'i') IN ('i', 'b', 'v') THEN 1 ELSE 0 END) OVER (ORDER BY g.ordinal) AS input_ordinal
  FROM args g
)
SELECT
  expanded.name,
  expanded.data_type,
  CASE expanded.mode
    WHEN 'i' THEN 'IN'
    WHEN 'o' THEN 'OUT'
    WHEN 'b' THEN 'INOUT'
    WHEN 'v' THEN 'IN'
    WHEN 't' THEN 'OUT'
    ELSE 'IN'
  END AS mode,
  expanded.ordinal,
  CASE
    WHEN expanded.mode IN ('i', 'b', 'v') AND expanded.pronargdefaults > 0 AND expanded.input_ordinal > expanded.pronargs - expanded.pronargdefaults THEN TRUE
    ELSE FALSE
  END AS has_default,
  expanded.signature_count
FROM expanded
ORDER BY expanded.ordinal;`.trim();
}

export type OraclePackageProcedureTarget = {
  connectionId: string;
  database: string;
  schema: string;
  packageName: string;
  member: OraclePackageMemberEntry;
};

export async function loadOraclePackageProcedureParameters(target: OraclePackageProcedureTarget): Promise<{ parameters: RoutineParameter[] } | { unavailable: "notCallable" | "overloaded" }> {
  const { connectionId, database, schema, packageName, member } = target;
  const specification = await api.getObjectSource(connectionId, database, schema, packageName, "PACKAGE");
  const isPublic = oraclePackageMemberEntries(specification.source).some(
    (entry) =>
      !entry.isFunction &&
      entry.databaseName === member.databaseName &&
      entry.databaseParameterNames.length === member.databaseParameterNames.length &&
      entry.databaseParameterNames.every((name, index) => name === member.databaseParameterNames[index] && entry.parameterTypes[index] === member.parameterTypes[index]),
  );
  if (!isPublic) return { unavailable: "notCallable" };

  // ALL_PROCEDURES includes no-argument members. Join each signature separately
  // so parameter rows from overloads, standalone procedures and functions cannot mix.
  const sql = `
SELECT
  a.ARGUMENT_NAME AS "name",
  a.DATA_TYPE AS "data_type",
  a.IN_OUT AS "mode",
  a.POSITION AS "ordinal",
  a.DEFAULTED AS "has_default",
  COUNT(DISTINCT p.SUBPROGRAM_ID) OVER () AS "signature_count"
FROM ALL_PROCEDURES p
LEFT JOIN ALL_ARGUMENTS a ON a.OWNER = p.OWNER
  AND a.OBJECT_ID = p.OBJECT_ID
  AND a.SUBPROGRAM_ID = p.SUBPROGRAM_ID
  AND a.DATA_LEVEL = 0
WHERE p.OWNER = ${quoteSqlLiteral(schema)}
  AND p.OBJECT_NAME = ${quoteSqlLiteral(packageName)}
  AND p.OBJECT_TYPE = 'PACKAGE'
  AND p.PROCEDURE_NAME = ${quoteSqlLiteral(member.databaseName)}
ORDER BY p.SUBPROGRAM_ID, a.SEQUENCE`.trim();
  // One extra row distinguishes a complete signature from a truncated result.
  const maxRows = Math.max(member.databaseParameterNames.length + 1, 2);
  const result = await queryRoutineParameters({ connectionId, database, schema, databaseType: "oracle" }, sql, maxRows);
  const signatureCount = Number(result.rows[0]?.[5]);
  if (signatureCount > 1) return { unavailable: "overloaded" };
  if (signatureCount !== 1) return { unavailable: "notCallable" };
  if (result.rows.some((row) => Number(row[3]) === 0 && row[1])) return { unavailable: "notCallable" };
  const rows = result.rows.filter((row) => Number(row[3]) > 0);
  if (rows.length !== member.databaseParameterNames.length || !rows.every((row, index) => row[0] === member.databaseParameterNames[index])) return { unavailable: "notCallable" };
  return { parameters: routineParametersFromResult({ ...result, rows }, "oracle") };
}

export function supportsRoutineParameterMetadata(databaseType?: DatabaseType): boolean {
  return (
    databaseType === "postgres" ||
    databaseType === "gaussdb" ||
    databaseType === "opengauss" ||
    databaseType === "mysql" ||
    databaseType === "doris" ||
    databaseType === "starrocks" ||
    databaseType === "sqlserver" ||
    databaseType === "oracle" ||
    databaseType === "dameng" ||
    databaseType === "oceanbase-oracle" ||
    databaseType === "databend" ||
    databaseType === "xugu"
  );
}

export function routineParametersQuery(options: Pick<LoadRoutineParametersOptions, "database" | "databaseType" | "schema" | "routineName" | "routineSignature">): string | null {
  if (!supportsRoutineParameterMetadata(options.databaseType)) return null;
  const effectiveSchema =
    options.schema || (options.databaseType === "postgres" || options.databaseType === "gaussdb" || options.databaseType === "opengauss" ? "public" : "") || (options.databaseType === "mysql" || options.databaseType === "doris" || options.databaseType === "starrocks" ? options.database : "");
  const schema = quoteSqlLiteral(effectiveSchema);
  const name = quoteSqlLiteral(options.routineName);
  if (options.databaseType === "gaussdb" || options.databaseType === "opengauss") {
    return gaussRoutineParametersQuery({ ...options, schema: effectiveSchema }, "pg_get_function_identity_arguments");
  }
  if (options.databaseType === "postgres") {
    return `
SELECT
  NULLIF(arg.name, '') AS name,
  arg.data_type,
  CASE arg.mode
    WHEN 'i' THEN 'IN'
    WHEN 'o' THEN 'OUT'
    WHEN 'b' THEN 'INOUT'
    WHEN 'v' THEN 'IN'
    WHEN 't' THEN 'OUT'
    ELSE 'IN'
  END AS mode,
  arg.ordinal,
  CASE
    WHEN COALESCE(arg.mode, 'i') IN ('i', 'b', 'v') AND p.pronargdefaults > 0 AND arg.input_ordinal > p.pronargs - p.pronargdefaults THEN TRUE
    ELSE FALSE
  END AS has_default
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN LATERAL (
  SELECT
    gs.ordinal AS ordinal,
    p.proargnames[gs.ordinal] AS name,
    CASE
      WHEN p.proallargtypes IS NULL THEN p.proargtypes[gs.ordinal - 1]
      ELSE p.proallargtypes[gs.ordinal]
    END::regtype::text AS data_type,
    COALESCE(p.proargmodes[gs.ordinal], 'i') AS mode,
    COUNT(*) FILTER (WHERE COALESCE(p.proargmodes[gs.ordinal], 'i') IN ('i', 'b', 'v')) OVER (ORDER BY gs.ordinal) AS input_ordinal
  FROM generate_series(1, COALESCE(array_length(p.proallargtypes, 1), p.pronargs)) AS gs(ordinal)
) arg
WHERE p.prokind = 'p'
  AND n.nspname = ${schema}
  AND p.proname = ${name}
ORDER BY arg.ordinal;`.trim();
  }
  if (options.databaseType === "mysql" || options.databaseType === "doris" || options.databaseType === "starrocks") {
    return `
SELECT
  PARAMETER_NAME AS name,
  DTD_IDENTIFIER AS data_type,
  COALESCE(PARAMETER_MODE, 'IN') AS mode,
  ORDINAL_POSITION AS ordinal,
  FALSE AS has_default
FROM information_schema.PARAMETERS
WHERE SPECIFIC_SCHEMA = ${schema}
  AND SPECIFIC_NAME = ${name}
  AND ORDINAL_POSITION > 0
ORDER BY ORDINAL_POSITION;`.trim();
  }
  if (options.databaseType === "databend") {
    return `
SELECT arguments
FROM system.procedures
WHERE name = ${name}
ORDER BY procedure_id
LIMIT 1;`.trim();
  }
  if (options.databaseType === "sqlserver") {
    return `
SELECT
  p.name AS name,
  t.name AS data_type,
  CASE WHEN p.is_output = 1 THEN 'OUT' ELSE 'IN' END AS mode,
  p.parameter_id AS ordinal,
  p.has_default_value AS has_default,
  p.max_length AS max_length,
  p.precision AS precision,
  p.scale AS scale,
  SCHEMA_NAME(t.schema_id) AS type_schema,
  t.is_user_defined AS is_user_defined
FROM sys.parameters p
JOIN sys.objects o ON o.object_id = p.object_id
JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.types t ON t.user_type_id = p.user_type_id
WHERE o.type IN ('P', 'PC')
  AND s.name = ${schema}
  AND o.name = ${name}
ORDER BY p.parameter_id;`.trim();
  }
  if (options.databaseType === "oracle" || options.databaseType === "dameng" || options.databaseType === "oceanbase-oracle") {
    // 达梦首个形参的 POSITION 为 0，按从 1 开始的 SEQUENCE 排序，避免首个双向参数被当作返回值过滤。
    const dameng = options.databaseType === "dameng";
    const dimensions = dameng
      ? `,
  DATA_LENGTH AS "data_length",
  DATA_PRECISION AS "data_precision",
  DATA_SCALE AS "data_scale"`
      : "";
    return `
SELECT
  ARGUMENT_NAME AS "name",
  DATA_TYPE AS "data_type",
  IN_OUT AS "mode",
  ${dameng ? "SEQUENCE" : "POSITION"} AS "ordinal",
  DEFAULTED AS "has_default"${dimensions}
FROM ALL_ARGUMENTS
WHERE OWNER = UPPER(${schema})
  AND OBJECT_NAME = UPPER(${name})
  AND POSITION ${dameng ? ">=" : ">"} 0
ORDER BY SEQUENCE;`.trim();
  }
  return null;
}

export interface RoutineMetadata {
  kind?: "PROCEDURE" | "FUNCTION";
  parameters: RoutineParameter[];
  returnType?: string;
}

export type XuguRoutineMetadata = RoutineMetadata;

/** Convert optional generic-JDBC wire metadata into the existing read-only panel model. */
export function jdbcRoutineMetadata(parameters: RoutineParameterMetadata[] | undefined): RoutineMetadata | null {
  if (parameters === undefined) return null;

  const ordered = parameters
    .map((parameter, index) => ({ parameter, index }))
    .sort((left, right) => routineMetadataOrdinal(left.parameter) - routineMetadataOrdinal(right.parameter) || left.index - right.index)
    .map(({ parameter }) => parameter);
  const returnParameter = ordered.find((parameter) => parameter.mode === "RETURN");
  return {
    parameters: ordered
      .filter((parameter) => parameter.mode !== "RETURN")
      .map((parameter, index) => ({
        name: parameter.name?.trim() || `arg${positiveRoutineOrdinal(parameter.ordinal) ?? index + 1}`,
        dataType: jdbcRoutineParameterType(parameter),
        mode: parameter.mode,
        ordinal: positiveRoutineOrdinal(parameter.ordinal) ?? index + 1,
        hasDefault: false,
        nullable: parameter.nullable,
      })),
    returnType: returnParameter ? jdbcRoutineParameterType(returnParameter) : undefined,
  };
}

function routineMetadataOrdinal(parameter: RoutineParameterMetadata): number {
  return typeof parameter.ordinal === "number" && Number.isFinite(parameter.ordinal) ? parameter.ordinal : Number.MAX_SAFE_INTEGER;
}

function positiveRoutineOrdinal(ordinal: number | null | undefined): number | undefined {
  return typeof ordinal === "number" && Number.isFinite(ordinal) && ordinal > 0 ? ordinal : undefined;
}

function jdbcRoutineParameterType(parameter: RoutineParameterMetadata): string {
  const typeName = parameter.type_name?.trim() || (typeof parameter.jdbc_type === "number" ? `JDBC ${parameter.jdbc_type}` : "UNKNOWN");
  if (/\([^)]*\)\s*$/.test(typeName)) return typeName;

  const jdbcType = parameter.jdbc_type;
  const precision = positiveMetadataSize(parameter.precision);
  const length = positiveMetadataSize(parameter.length);
  const scale = typeof parameter.scale === "number" && Number.isFinite(parameter.scale) && parameter.scale >= 0 ? parameter.scale : undefined;
  if (jdbcType === 2 || jdbcType === 3) {
    if (precision === undefined) return typeName;
    return scale === undefined ? `${typeName}(${precision})` : `${typeName}(${precision},${scale})`;
  }
  if (jdbcType === 92 || jdbcType === 93 || jdbcType === 2013 || jdbcType === 2014) {
    return scale === undefined ? typeName : `${typeName}(${scale})`;
  }
  if (jdbcType === 1 || jdbcType === 12 || jdbcType === -1 || jdbcType === -15 || jdbcType === -9 || jdbcType === -16 || jdbcType === -2 || jdbcType === -3 || jdbcType === -4) {
    const size = length ?? precision;
    return size === undefined ? typeName : `${typeName}(${size})`;
  }
  return typeName;
}

function positiveMetadataSize(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

interface XuguRoutineToken {
  kind: "word" | "quoted-identifier" | "string" | "symbol";
  text: string;
  start: number;
  end: number;
}

/**
 * XuguDB does not expose ALL_ARGUMENTS on every supported server version.
 * Its DBeaver extension therefore parses ALL_PROCEDURES.DEFINE as well. Keep
 * this parser deliberately limited to the declaration header: the PL/SQL body
 * is never interpreted and malformed definitions fail closed with no metadata.
 */
export function xuguRoutineMetadataFromDefinition(definition: string): XuguRoutineMetadata {
  return routineDeclarationMetadata(definition, "xugu");
}

function routineDeclarationMetadata(definition: string, dialect: "xugu" | "dameng"): RoutineMetadata {
  const dameng = dialect === "dameng";
  const tokens = tokenizeXuguRoutineDefinition(definition, dameng);
  if (!tokens) return { parameters: [] };
  const kindIndex = tokens.findIndex((token) => isWord(token, "PROCEDURE") || isWord(token, "FUNCTION"));
  if (kindIndex < 0) return { parameters: [] };
  if (dameng) {
    const prefix = tokens
      .slice(0, kindIndex + 1)
      .map((token) => token.text)
      .join(" ");
    if (!/^(?:CREATE(?: OR REPLACE)? |ALTER )?PROCEDURE$/i.test(prefix)) return { parameters: [] };
  }

  const kind = tokens[kindIndex].text.toUpperCase() as "PROCEDURE" | "FUNCTION";
  let nameStart = kindIndex + 1;
  if (dameng && isWord(tokens[nameStart], "IF") && isWord(tokens[nameStart + 1], "NOT") && isWord(tokens[nameStart + 2], "EXISTS")) nameStart += 3;
  const nameEndIndex = xuguRoutineNameEndIndex(tokens, nameStart);
  if (nameEndIndex < 0) return dameng ? { parameters: [] } : { kind, parameters: [] };

  let headerIndex = nameEndIndex;
  if (dameng && isWord(tokens[headerIndex], "WITH") && isWord(tokens[headerIndex + 1], "ENCRYPTION")) headerIndex += 2;
  let parameterCloseIndex = -1;
  let parameters: RoutineParameter[] = [];
  if (tokens[headerIndex]?.text === "(") {
    parameterCloseIndex = matchingTokenParenIndex(tokens, headerIndex);
    if (parameterCloseIndex < 0) return dameng ? { parameters: [] } : { kind, parameters: [] };
    const parsed = parseXuguRoutineParameters(definition, tokens, headerIndex + 1, parameterCloseIndex, dialect);
    if (!parsed) return { parameters: [] };
    parameters = parsed;
    headerIndex = parameterCloseIndex + 1;
  }
  if (dameng) {
    if (isWord(tokens[headerIndex], "AUTHID") && (isWord(tokens[headerIndex + 1], "CURRENT_USER") || isWord(tokens[headerIndex + 1], "DEFINER"))) headerIndex += 2;
    if (!isWord(tokens[headerIndex], "AS") && !isWord(tokens[headerIndex], "IS")) return { parameters: [] };
  }

  const returnType = kind === "FUNCTION" ? xuguFunctionReturnType(definition, tokens, headerIndex) : undefined;
  return { kind, parameters, returnType };
}

function tokenizeXuguRoutineDefinition(definition: string, dameng: boolean): XuguRoutineToken[] | null {
  const tokens: XuguRoutineToken[] = [];
  let index = 0;
  let depth = 0;
  while (index < definition.length) {
    const char = definition[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if ((char === "-" && definition[index + 1] === "-") || (dameng && char === "/" && definition[index + 1] === "/")) {
      index += 2;
      while (index < definition.length && definition[index] !== "\n" && definition[index] !== "\r") index += 1;
      continue;
    }
    if (char === "/" && definition[index + 1] === "*") {
      const close = definition.indexOf("*/", index + 2);
      if (close < 0) return null;
      index = close + 2;
      continue;
    }
    if (dameng && /[qQnN]/.test(char)) {
      const end = readOracleAlternativeQuoteEnd(definition, index);
      if (end !== undefined) {
        tokens.push({ kind: "string", text: definition.slice(index, end), start: index, end });
        index = end;
        continue;
      }
    }
    if (char === "'" || char === '"') {
      const start = index;
      const quote = char;
      let closed = false;
      index += 1;
      while (index < definition.length) {
        if (definition[index] !== quote) {
          index += 1;
          continue;
        }
        if (definition[index + 1] === quote) {
          index += 2;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      if (!closed) return null;
      tokens.push({ kind: quote === "'" ? "string" : "quoted-identifier", text: definition.slice(start, index), start, end: index });
      continue;
    }
    if (/[A-Za-z_#$]/.test(char)) {
      const start = index;
      index += 1;
      while (index < definition.length && /[A-Za-z0-9_#$%]/.test(definition[index])) index += 1;
      const text = definition.slice(start, index);
      tokens.push({ kind: "word", text, start, end: index });
      // 达梦只需解析顶层 AS/IS 之前的声明，过程体中的引号和局部过程不参与参数识别。
      if (dameng && depth === 0 && /^(AS|IS)$/i.test(text)) break;
      continue;
    }
    if (dameng) {
      if (char === "(") depth += 1;
      if (char === ")") depth -= 1;
      if (depth < 0 || char === ";") return null;
    }
    const start = index;
    if (char === ":" && definition[index + 1] === "=") index += 2;
    else index += 1;
    tokens.push({ kind: "symbol", text: definition.slice(start, index), start, end: index });
  }
  return tokens;
}

function xuguRoutineNameEndIndex(tokens: XuguRoutineToken[], startIndex: number): number {
  const first = tokens[startIndex];
  if (!isIdentifierToken(first)) return -1;
  let index = startIndex + 1;
  while (tokens[index]?.text === "." && isIdentifierToken(tokens[index + 1])) index += 2;
  return index;
}

function isIdentifierToken(token?: XuguRoutineToken): boolean {
  return token?.kind === "word" || token?.kind === "quoted-identifier";
}

function isWord(token: XuguRoutineToken | undefined, word: string): boolean {
  return token?.kind === "word" && token.text.toUpperCase() === word;
}

function matchingTokenParenIndex(tokens: XuguRoutineToken[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].text === "(") depth += 1;
    if (tokens[index].text === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function parseXuguRoutineParameters(definition: string, tokens: XuguRoutineToken[], startIndex: number, endIndex: number, dialect: "xugu" | "dameng"): RoutineParameter[] | null {
  if (startIndex === endIndex) return [];
  const ranges: Array<[number, number]> = [];
  let depth = 0;
  let rangeStart = startIndex;
  for (let index = startIndex; index < endIndex; index += 1) {
    if (tokens[index].text === "(") depth += 1;
    if (tokens[index].text === ")") depth = Math.max(0, depth - 1);
    if (tokens[index].text === "," && depth === 0) {
      ranges.push([rangeStart, index]);
      rangeStart = index + 1;
    }
  }
  ranges.push([rangeStart, endIndex]);

  const parameters: RoutineParameter[] = [];
  for (const [index, [start, end]] of ranges.entries()) {
    const parameter = parseXuguRoutineParameter(definition, tokens, start, end, index + 1, dialect);
    // 丢掉某个形参会导致后续实参错位，声明必须完整可解析。
    if (!parameter && dialect === "dameng") return null;
    if (parameter) parameters.push(parameter);
  }
  return parameters;
}

function parseXuguRoutineParameter(definition: string, tokens: XuguRoutineToken[], startIndex: number, endIndex: number, ordinal: number, dialect: "xugu" | "dameng"): RoutineParameter | null {
  if (startIndex >= endIndex || !isIdentifierToken(tokens[startIndex])) return null;
  // 达梦命名实参会带双引号，普通形参须先按数据库规则转成大写，显式引用的名称则保留原样。
  const nameToken = tokens[startIndex];
  const name = dialect === "dameng" && nameToken.kind === "word" ? nameToken.text.toUpperCase() : unquoteXuguIdentifier(nameToken.text);
  let typeStartIndex = startIndex + 1;
  let mode: RoutineParameterMode = "IN";
  if (isWord(tokens[typeStartIndex], "INOUT")) {
    mode = "INOUT";
    typeStartIndex += 1;
  } else if (isWord(tokens[typeStartIndex], "IN")) {
    if (isWord(tokens[typeStartIndex + 1], "OUT")) {
      mode = "INOUT";
      typeStartIndex += 2;
    } else {
      mode = "IN";
      typeStartIndex += 1;
    }
  } else if (isWord(tokens[typeStartIndex], "OUT")) {
    const inOut = dialect === "dameng" && isWord(tokens[typeStartIndex + 1], "IN");
    mode = inOut ? "INOUT" : "OUT";
    typeStartIndex += inOut ? 2 : 1;
  }

  let depth = 0;
  let defaultIndex = -1;
  for (let index = typeStartIndex; index < endIndex; index += 1) {
    if (tokens[index].text === "(") depth += 1;
    if (tokens[index].text === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (isWord(tokens[index], "DEFAULT") || tokens[index].text === ":=" || tokens[index].text === "=")) {
      defaultIndex = index;
      break;
    }
  }

  const typeEndIndex = defaultIndex >= 0 ? defaultIndex : endIndex;
  if (typeStartIndex >= typeEndIndex) return null;
  if (dialect === "dameng" && (!name || !isIdentifierToken(tokens[typeStartIndex]))) return null;
  const dataType = xuguTokenRangeText(definition, tokens, typeStartIndex, typeEndIndex, dialect).replace(/\s+/g, " ");
  if (!dataType) return null;
  const defaultValue = defaultIndex >= 0 ? xuguTokenRangeText(definition, tokens, defaultIndex + 1, endIndex, dialect) : undefined;
  if (defaultIndex >= 0 && !defaultValue) return null;
  return {
    name,
    dataType,
    mode,
    ordinal,
    hasDefault: defaultIndex >= 0,
    defaultValue,
  };
}

function xuguFunctionReturnType(definition: string, tokens: XuguRoutineToken[], startIndex: number): string | undefined {
  let returnIndex = -1;
  for (let index = startIndex; index < tokens.length; index += 1) {
    if (isWord(tokens[index], "AS") || isWord(tokens[index], "IS")) break;
    if (isWord(tokens[index], "RETURN")) {
      returnIndex = index;
      break;
    }
  }
  if (returnIndex < 0) return undefined;
  let endIndex = returnIndex + 1;
  let depth = 0;
  while (endIndex < tokens.length) {
    const token = tokens[endIndex];
    if (token.text === "(") depth += 1;
    if (token.text === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (isWord(token, "AS") || isWord(token, "IS") || isWord(token, "AUTHID") || isWord(token, "PIPELINED") || isWord(token, "DETERMINISTIC"))) break;
    endIndex += 1;
  }
  if (returnIndex + 1 >= endIndex) return undefined;
  return xuguTokenRangeText(definition, tokens, returnIndex + 1, endIndex).replace(/\s+/g, " ") || undefined;
}

function xuguTokenRangeText(definition: string, tokens: XuguRoutineToken[], startIndex: number, endIndex: number, dialect: "xugu" | "dameng" = "xugu"): string {
  if (startIndex >= endIndex) return "";
  if (dialect === "dameng") {
    // 保留引号内的原文，跨注释的相邻词之间只补空格。
    let text = tokens[startIndex].text;
    for (let index = startIndex + 1; index < endIndex; index += 1) {
      if (tokens[index - 1].end < tokens[index].start) text += " ";
      text += tokens[index].text;
    }
    return text;
  }
  return stripXuguSqlComments(definition.slice(tokens[startIndex].start, tokens[endIndex - 1].end)).trim();
}

function stripXuguSqlComments(value: string): string {
  let result = "";
  let index = 0;
  let quote = "";
  while (index < value.length) {
    const char = value[index];
    if (quote) {
      result += char;
      if (char === quote) {
        if (value[index + 1] === quote) {
          result += value[index + 1];
          index += 2;
          continue;
        }
        quote = "";
      }
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      result += char;
      index += 1;
      continue;
    }
    if (char === "-" && value[index + 1] === "-") {
      result += " ";
      index += 2;
      while (index < value.length && value[index] !== "\n" && value[index] !== "\r") index += 1;
      continue;
    }
    if (char === "/" && value[index + 1] === "*") {
      result += " ";
      const close = value.indexOf("*/", index + 2);
      if (close < 0) break;
      index = close + 2;
      continue;
    }
    result += char;
    index += 1;
  }
  return result;
}

function unquoteXuguIdentifier(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  return value.slice(1, -1).replace(/""/g, '"');
}

export function routineParametersFromResult(result: QueryResult, databaseType?: DatabaseType): RoutineParameter[] {
  if (databaseType === "databend") return databendRoutineParametersFromResult(result);
  const sqlServerMetadata =
    databaseType === "sqlserver"
      ? {
          maxLength: result.columns.findIndex((column) => column.toLowerCase() === "max_length"),
          precision: result.columns.findIndex((column) => column.toLowerCase() === "precision"),
          scale: result.columns.findIndex((column) => column.toLowerCase() === "scale"),
          typeSchema: result.columns.findIndex((column) => column.toLowerCase() === "type_schema"),
          isUserDefined: result.columns.findIndex((column) => column.toLowerCase() === "is_user_defined"),
        }
      : null;
  return result.rows
    .map((row, index) => {
      const mode = normalizeParameterMode(row[2]);
      const dataType = databaseType === "dameng" ? damengParameterDeclarationType(row, mode) : String(row[1] || "");
      return {
        name: String(row[0] || `arg${index + 1}`),
        dataType: sqlServerMetadata ? sqlServerParameterDeclarationType(dataType, row, sqlServerMetadata) : dataType,
        mode,
        ordinal: Number(row[3] || index + 1),
        hasDefault: normalizeBoolean(row[4]),
      };
    })
    .filter((parameter) => parameter.mode !== "RETURN");
}

function damengArgumentDimension(value: unknown): number {
  return /^\d+$/.test(String(value ?? "").trim()) ? Number(value) : NaN;
}

function damengParameterDeclarationType(row: unknown[], mode: RoutineParameterMode): string {
  const type = String(row[1] || "").trim();
  const scale = damengArgumentDimension(row[7]);
  if (/^(DECIMAL|DEC|NUMERIC|NUMBER)$/i.test(type)) {
    // DM8 的定点参数可能仅在 DATA_LENGTH 中记录精度，缺失的标度不能按零位小数处理。
    const precision = positiveMetadataSize(damengArgumentDimension(row[6] ?? row[5]));
    if (precision && precision <= 38 && scale <= precision) return jdbcRoutineParameterType({ mode, type_name: type, jdbc_type: 3, precision, scale });
  } else if (/^(N?VARCHAR2?|N?CHAR|VARBINARY|BINARY|RAW)$/i.test(type)) {
    const length = positiveMetadataSize(damengArgumentDimension(row[5]));
    if (length && length <= 32767) {
      // 达梦用标度 7 和 8 分别标识变长、定长字符串的字符长度单位。
      if ((scale === 7 && /^VARCHAR2?$/i.test(type)) || (scale === 8 && /^CHAR$/i.test(type))) return `${type}(${length} CHAR)`;
      return jdbcRoutineParameterType({ mode, type_name: type, jdbc_type: 12, length });
    }
  } else if (/^(TIME|DATETIME|TIMESTAMP)( WITH (LOCAL )?TIME ZONE)?$/i.test(type)) {
    if (scale <= 9) return type.replace(/^\w+/, `$&(${scale})`);
  } else {
    return type;
  }
  if (mode === "INOUT" || mode === "OUT") throw new SyntaxError("Invalid Dameng output parameter dimensions");
  return type;
}

interface SqlServerParameterMetadataIndexes {
  maxLength: number;
  precision: number;
  scale: number;
  typeSchema: number;
  isUserDefined: number;
}

function sqlServerParameterDeclarationType(baseType: string, row: unknown[], indexes: SqlServerParameterMetadataIndexes): string {
  const typeName = baseType.trim();
  if (!typeName) return "";
  if (normalizeBoolean(valueAt(row, indexes.isUserDefined))) {
    const schema = String(valueAt(row, indexes.typeSchema) || "").trim();
    const qualifiedType = quoteSqlServerIdentifier(typeName);
    return schema ? `${quoteSqlServerIdentifier(schema)}.${qualifiedType}` : qualifiedType;
  }

  const normalizedType = typeName.toLowerCase();
  const maxLength = Number(valueAt(row, indexes.maxLength));
  if (["varchar", "char", "varbinary", "binary"].includes(normalizedType) && Number.isFinite(maxLength)) {
    return `${typeName}(${maxLength === -1 ? "max" : Math.max(1, maxLength)})`;
  }
  if (["nvarchar", "nchar"].includes(normalizedType) && Number.isFinite(maxLength)) {
    return `${typeName}(${maxLength === -1 ? "max" : Math.max(1, Math.floor(maxLength / 2))})`;
  }

  const precision = Number(valueAt(row, indexes.precision));
  const scale = Number(valueAt(row, indexes.scale));
  if (["decimal", "numeric"].includes(normalizedType) && Number.isFinite(precision) && Number.isFinite(scale)) {
    return `${typeName}(${precision},${scale})`;
  }
  if (["datetime2", "datetimeoffset", "time"].includes(normalizedType) && Number.isFinite(scale)) {
    return `${typeName}(${scale})`;
  }
  if (normalizedType === "float" && Number.isFinite(precision)) {
    return `${typeName}(${precision})`;
  }
  return typeName;
}

function valueAt(row: unknown[], index: number): unknown {
  return index >= 0 ? row[index] : undefined;
}

function quoteSqlServerIdentifier(value: string): string {
  return `[${value.replace(/]/g, "]]")}]`;
}

function databendRoutineParametersFromResult(result: QueryResult): RoutineParameter[] {
  const argumentsIndex = result.columns.findIndex((column) => column.toLowerCase() === "arguments");
  const signature = String(result.rows[0]?.[argumentsIndex >= 0 ? argumentsIndex : 0] || "");
  const inputTypes = databendInputTypesFromArguments(signature);
  return inputTypes.map((dataType, index) => ({
    name: `arg${index + 1}`,
    dataType,
    mode: "IN",
    ordinal: index + 1,
    hasDefault: false,
  }));
}

function databendInputTypesFromArguments(signature: string): string[] {
  const openIndex = signature.indexOf("(");
  if (openIndex < 0) return [];
  let depth = 0;
  for (let index = openIndex; index < signature.length; index += 1) {
    const char = signature[index];
    if (char === "(") depth += 1;
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return splitTopLevelComma(signature.slice(openIndex + 1, index)).filter(Boolean);
      }
    }
  }
  return [];
}

function splitTopLevelComma(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of value) {
    if (char === "(") depth += 1;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function normalizeParameterMode(value: unknown): RoutineParameterMode {
  const mode = String(value || "IN")
    .toUpperCase()
    .replace(/\s+/g, "");
  if (mode === "IN") return "IN";
  if (mode === "OUT") return "OUT";
  if (mode === "INOUT" || mode === "IN/OUT") return "INOUT";
  if (mode === "RETURN") return "RETURN";
  return "UNKNOWN";
}

function normalizeBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value || "").toLowerCase();
  return text === "true" || text === "yes" || text === "y" || text === "1";
}

function quoteSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
