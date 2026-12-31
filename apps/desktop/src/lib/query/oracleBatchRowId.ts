import type { HiddenPrimaryKeyProjection } from "@/lib/sql/editableQueryHiddenKeys";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { classifySqlRisk, sqlSafetyText } from "@/lib/sql/sqlRisk";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { DBX_ROWID_COLUMN } from "@/lib/table/tableEditing";
import type { QueryResult } from "@/types/database";

type Projection = NonNullable<QueryResult["oracleRowIdProjection"]>;

export interface OracleBatchRowIds {
  sql: string;
  statements: { source: string; projection?: Projection }[];
}

/** Enrich projections, never split the request or change the transaction boundary. */
export async function prepareOracleBatchRowIds(sql: string, options: SqlParameterOptions, prepare: (statement: string) => Promise<{ sql: string; hiddenPrimaryKeys: HiddenPrimaryKeyProjection[] }>, stop: () => boolean): Promise<OracleBatchRowIds | undefined> {
  const ranges = splitSqlStatementRanges(sql, "oracle", options);
  if (ranges.length < 2) return;
  // An earlier schema change, PL/SQL block or write invalidates pre-dispatch
  // metadata. Only consider independent SELECTs, never a mixed script.
  const { statements } = classifySqlRisk(sql, { dialect: "oracle" });
  if (statements.length !== ranges.length || statements.some((item) => item.firstKeyword !== "select" || item.risk !== "read")) return;
  if (/\b(?:into|update|nextval|currval|dbms_session|dbms_lock|dbms_transaction)\b|@|:=/i.test(sqlSafetyText(sql, "oracle"))) return;

  const plan: OracleBatchRowIds = { sql, statements: ranges.map(({ sql: source }) => ({ source })) };
  // Bound dictionary concurrency and share one preflight deadline across the batch.
  for (let start = 0; start < ranges.length && !stop(); start += 4) {
    await Promise.all(
      plan.statements.slice(start, start + 4).map(async (entry) => {
        const prepared = await prepare(entry.source);
        const [key] = prepared.hiddenPrimaryKeys;
        if (prepared.hiddenPrimaryKeys.length === 1 && key?.sourceName === DBX_ROWID_COLUMN) entry.projection = { sql: prepared.sql, alias: key.alias };
      }),
    );
  }
  // Preserve every separator, hint and naming comment outside the replaced ranges.
  const parts: string[] = [];
  let end = 0;
  for (const [index, range] of ranges.entries()) {
    const projection = plan.statements[index]?.projection;
    if (!projection) continue;
    parts.push(sql.slice(end, range.from), projection.sql);
    end = range.to;
  }
  parts.push(sql.slice(end));
  plan.sql = parts.join("");
  return plan;
}

export function bindOracleRowId(result: QueryResult, projection: Projection) {
  // The locator is appended, never inferred from a user column's DBX-like name.
  const last = result.columns.length - 1;
  if (result.columns[last] !== projection.alias || result.columns.findIndex((name) => name.toUpperCase() === projection.alias) !== last) return;
  result.hidden_column_indexes = [last];
  result.oracleRowIdProjection = projection;
  if (result.legacy_export_source) {
    result.legacy_export_source.statementSql = projection.sql;
    result.legacy_export_source.hiddenPrimaryKeys = [{ sourceName: DBX_ROWID_COLUMN, alias: projection.alias }];
  }
}

export function bindOracleBatchRowIds(results: QueryResult[], plan: OracleBatchRowIds, markAmbiguous: (result: QueryResult) => void) {
  // Only a complete, entirely unindexed response permits positional fallback.
  // In particular, never shift a later statement into a failed one's slot.
  const positional = results.length === plan.statements.length && results.every((result) => result.statement_index === undefined && !result.server_message && !result.execution_error && result.columns.length > 0);
  const counts = new Map<number, number>();
  for (const { statement_index: index } of results) {
    if (index !== undefined) counts.set(index, (counts.get(index) ?? 0) + 1);
  }
  for (const [position, result] of results.entries()) {
    if (!result.columns.length || result.server_message || result.execution_error) continue;
    const index = positional ? position : result.statement_index;
    const entry = index === undefined || (!positional && counts.get(index) !== 1) ? undefined : plan.statements[index];
    if (!entry || result.sourceStatement !== entry.source) {
      markAmbiguous(result);
      continue;
    }
    if (entry.projection) bindOracleRowId(result, entry.projection);
  }
}
