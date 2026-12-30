import { buildOracleObjectErrorsSql } from "@/lib/database/oracleInvalidObjects";
import { queryResultMessages } from "@/lib/query/queryResultMessages";
import { sqlErrorMessageText } from "@/lib/sql/errorPosition";
import { oracleCompilationHeader, oracleDeclarationDiagnosticOffset } from "@/lib/table/routineSourceDiagnosticOffset";
import type { DatabaseType, QueryMessage, QueryResult, QueryTab } from "@/types/database";

type Report = NonNullable<QueryTab["objectSourceCompileErrors"]>;
type Message = Report["messages"][number];

function genericWarning(text: string): boolean {
  return /^(?:The execution is complete, but with warnings|(?:ORA|OBE)-24344: success with compilation error)\.?$/i.test(text.trim());
}

export function firstCompilerErrorPosition(report: Report | undefined) {
  const first = report?.messages.find((message) => message.attribute === "ERROR" && !message.unlocated);
  return first && { line: first.line, column: first.position };
}

export function visibleQueryMessages(messages: QueryMessage[], report?: Report | null) {
  if (!report?.messages.length) return messages;
  return messages.filter((item) => !genericWarning(item.message) || item.detail || item.hint);
}

export function isOracleCompilationError(text: string): boolean {
  return /(?:ORA|OBE)-24344\b/i.test(text);
}

// The native Oracle driver can already supply positions from the compiling session.
function driverDiagnostics(text: string): Message[] {
  return Array.from(text.matchAll(/^\s*Line (\d+), column (\d+):[ \t]*(.+)$/gim), ([, line, column, detail]) => ({ attribute: "ERROR", line: Number(line), position: Number(column), text: detail.trim() }));
}

function readDiagnostics(result: QueryResult | undefined): Message[] {
  if (!result || result.execution_error) return [];
  return result.rows.flatMap(([level, line, position, text]) => {
    const attribute = String(level).toUpperCase();
    if (!["ERROR", "WARNING"].includes(attribute) || typeof text !== "string" || !text.trim()) return [];
    return [{ attribute, line: Number(line), position: Number(position), text }];
  });
}

// Both verified writes and executed DDL use declaration-relative, byte-based
// dictionary coordinates. The editor uses document-relative UTF-16 columns.
export function locateCompilerMessages(document: string, messages: Message[], statement = document, from = 0) {
  const header = oracleCompilationHeader(statement);
  const located = messages.map((message) => {
    const offset = oracleDeclarationDiagnosticOffset(statement, message, message.text, header);
    if (offset === null) return { ...message, unlocated: true };
    const prefix = document.slice(0, from + offset);
    return { ...message, line: prefix.split("\n").length, position: prefix.length - prefix.lastIndexOf("\n") };
  });
  return located.sort((a, b) => Number(b.attribute === "ERROR") - Number(a.attribute === "ERROR") || a.line - b.line || a.position - b.position);
}

export async function executionCompilerReport(input: { databaseType: DatabaseType; executionId: string; document: string; result: QueryResult; manualTransaction?: { schema?: string }; read: (sql: string) => Promise<QueryResult | undefined> }): Promise<Report | undefined> {
  const { databaseType, executionId, document, result, read } = input;
  const statement = result.sourceStatement;
  if (!statement || (result.executedStatement && result.executedStatement !== statement)) return;
  const from = result.sourceFrom ?? document.indexOf(statement);
  if (from < 0 || !document.startsWith(statement, from) || (result.sourceFrom === undefined && document.lastIndexOf(statement) !== from)) return;
  const unit = oracleCompilationHeader(statement);
  if (!unit || unit.objectType === "VIEW" || unit.conditional) return;
  const text = result.execution_error
    ? sqlErrorMessageText(result)
    : queryResultMessages(result)
        .map((item) => item.message)
        .join("\n");
  const compilationError = isOracleCompilationError(text);
  let messages = compilationError ? driverDiagnostics(text) : [];
  if (!messages.length) {
    // Never read stale object errors for a rejected statement. Some JDBC
    // versions return the warning as INFO, others omit it altogether.
    if (!compilationError && (result.execution_error || (databaseType !== "oceanbase-oracle" && !/with warnings|compilation error/i.test(text)))) return;
    const owner = unit.owner ?? input.manualTransaction?.schema;
    // An independent read cannot infer the transaction's CURRENT_SCHEMA.
    if (input.manualTransaction && !owner) return;
    const sql = buildOracleObjectErrorsSql(owner, { name: unit.name, type: unit.objectType.replaceAll("_", " ") }, "diagnostics");
    messages = readDiagnostics(await read(sql));
  }
  if (!messages.some((message) => message.attribute === "ERROR")) return;
  return { executionId, objectType: unit.objectType, name: unit.name, messages: locateCompilerMessages(document, messages, statement, from) };
}
