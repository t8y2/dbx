import type { DatabaseType, QueryResult } from "@/types/database.ts";
import { buildTableSelectSql } from "@/lib/table/tableSelectSql.ts";

export const TABLE_DATA_EXPORT_PAGE_SIZE = 10_000;
export const TABLE_DATA_EXPORT_MAX_ROWS = 2_147_483_647;

export function supportsExportReadBatches(databaseType?: DatabaseType): boolean {
  return databaseType !== "victoriametrics";
}

// Counting a MySQL view can execute the entire join before the first export row.
export function skipMySqlViewExportCount(databaseType: DatabaseType | undefined, tableType?: string): boolean {
  return databaseType === "mysql" && tableType?.trim().toUpperCase() === "VIEW";
}

export interface TableDataExportCursorPageOptions {
  maxRows: number;
  fetchSize: number;
  pageSize: number;
  resultSessionId?: string;
}

export interface FetchTableDataForExportOptions {
  databaseType?: DatabaseType;
  identifierQuote?: string;
  schema?: string;
  tableName: string;
  tableType?: string;
  columns?: string[];
  pageSize?: number;
  rowLimit?: number | null;
  useAgentCursor?: boolean;
  buildPageSql?: (options: { databaseType?: DatabaseType; schema?: string; tableName: string; tableType?: string; columns?: string[]; limit: number; offset: number }) => Promise<string> | string;
  executePage: (sql: string, cursorOptions?: TableDataExportCursorPageOptions) => Promise<QueryResult>;
  closeCursor?: (sessionId?: string) => Promise<void>;
}

export async function fetchTableDataForExport(options: FetchTableDataForExportOptions): Promise<QueryResult> {
  const pageSize = Math.max(1, options.pageSize ?? TABLE_DATA_EXPORT_PAGE_SIZE);
  const rowLimit = options.rowLimit ?? Infinity;
  if (!supportsExportReadBatches(options.databaseType)) {
    const query = await (options.buildPageSql ?? buildTableSelectSql)({
      databaseType: options.databaseType,
      schema: options.schema,
      tableName: options.tableName,
      tableType: options.tableType,
      columns: options.columns,
      limit: Math.min(pageSize, rowLimit),
      offset: 0,
    });
    const result = await options.executePage(query);
    return result.rows.length > rowLimit ? { ...result, rows: result.rows.slice(0, rowLimit) } : result;
  }
  let offset = 0;
  const rows: QueryResult["rows"] = [];
  let columns: string[] = [];
  let executionTimeMs = 0;
  let sessionId: string | undefined;

  try {
    while (true) {
      const remaining = rowLimit - rows.length;
      // Cursor requests keep a stable page size. Apply the export cap to the rows written.
      const limit = options.useAgentCursor ? pageSize : Math.min(pageSize, remaining);
      const sql = await (options.buildPageSql ?? buildTableSelectSql)({
        databaseType: options.databaseType,
        identifierQuote: options.identifierQuote,
        schema: options.schema,
        tableName: options.tableName,
        tableType: options.tableType,
        columns: options.columns,
        limit,
        offset,
      });
      const result = await options.executePage(
        sql,
        options.useAgentCursor
          ? {
              maxRows: TABLE_DATA_EXPORT_MAX_ROWS,
              fetchSize: pageSize,
              pageSize,
              resultSessionId: sessionId,
            }
          : undefined,
      );
      const nextSessionId = result.session_id?.trim() || undefined;
      if (options.useAgentCursor) {
        sessionId = nextSessionId ?? sessionId;
        if (result.truncated || typeof result.has_more !== "boolean") throw new Error("Incomplete cursor result during table export");
        if (result.has_more && !nextSessionId) throw new Error("Result session ended before table export completed");
      }
      if (columns.length === 0) columns = result.columns;
      rows.push(...(result.rows.length > remaining ? result.rows.slice(0, remaining) : result.rows));
      executionTimeMs += result.execution_time_ms ?? 0;
      sessionId = nextSessionId;

      const finished = options.useAgentCursor ? result.has_more !== true : result.rows.length < limit;
      if (rows.length >= rowLimit || finished) {
        return {
          columns,
          rows,
          affected_rows: 0,
          execution_time_ms: executionTimeMs,
          truncated: false,
          session_id: undefined,
          has_more: false,
        };
      }
      offset += result.rows.length;
    }
  } finally {
    if (options.useAgentCursor && options.closeCursor) {
      try {
        await options.closeCursor(sessionId);
      } catch {}
    }
  }
}
