import type { DatabaseType, SqlReferenceAnalysis } from "@/types/database";
import { duplicateResultColumns } from "./duplicateResultColumns";
import { buildOracleSyntaxDiagnostics, oracleInsertDiagnostics } from "./oracleSyntaxDiagnostics";
import { analyzeMysqlRoutineSyntax, supportsMysqlRoutineSyntaxDiagnostics } from "./mysqlRoutineSyntaxDiagnostics";
import { buildSqlServerRoutineSyntaxDiagnostics } from "./sqlServerRoutineSyntaxDiagnostics";
import { isSqlSemanticDiagnosticInputContext, shouldRunSqlSemanticDiagnostics, sqlSemanticDiagnosticRangesForViewport, sqlServerRoutineDefinitionRangesForViewport } from "./semantic/diagnostics";
import { buildSqlSemanticModel } from "./semantic/model";
import { mergeSqlSemanticReferenceAnalysis } from "./semantic/references";
import type { SqlSemanticBuildOptions } from "./semantic/types";
import type { SqlParameterOptions } from "./sqlParameters";
import { executableStatementRanges, type SqlTextRange } from "./sqlStatementRanges";

export interface SqlDiagnosticAnalysisRequest {
  sql: string;
  cursor: number;
  databaseType?: DatabaseType;
  dialect?: SqlSemanticBuildOptions["dialect"];
  driverProfile?: string;
  parameterOptions?: SqlParameterOptions;
  visibleRanges: readonly { from: number; to: number }[];
  duplicateColumnsOnly?: boolean;
  /** Already filtered for the exact document, dialect, parameters and viewport. */
  visibleStatements?: SqlTextRange[];
  referenceAnalysis?: SqlReferenceAnalysis;
}

export function analyzeSqlDiagnosticDocument(request: SqlDiagnosticAnalysisRequest) {
  const { sql, cursor, databaseType, visibleRanges, parameterOptions } = request;
  const fullAnalysis = !request.duplicateColumnsOnly && shouldRunSqlSemanticDiagnostics(sql, cursor, { databaseType });
  const shouldRun = !!request.duplicateColumnsOnly || fullAnalysis;
  const cachedStatements = shouldRun && databaseType !== "sqlserver" && (!request.visibleStatements || (fullAnalysis && databaseType === "mysql" && supportsMysqlRoutineSyntaxDiagnostics(request.driverProfile))) ? executableStatementRanges(sql, databaseType, parameterOptions) : undefined;
  const diagnosticRanges = shouldRun ? (request.visibleStatements ?? sqlSemanticDiagnosticRangesForViewport(sql, visibleRanges, databaseType, cachedStatements, parameterOptions)) : [];
  const sqlServerRoutineRanges = fullAnalysis && databaseType === "sqlserver" ? sqlServerRoutineDefinitionRangesForViewport(sql, visibleRanges) : [];
  return {
    shouldRun,
    inputContext: fullAnalysis && isSqlSemanticDiagnosticInputContext(sql, cursor, { databaseType }),
    diagnosticRanges,
    duplicateColumns: duplicateResultColumns(diagnosticRanges, request),
    sqlServerRoutineRanges,
    oracleInsertIssues: shouldRun ? oracleInsertDiagnostics(sql, databaseType, diagnosticRanges, cachedStatements) : [],
    oracleSyntaxDiagnostics: fullAnalysis ? buildOracleSyntaxDiagnostics(sql, databaseType) : [],
    mysqlRoutineAnalysis: fullAnalysis && databaseType === "mysql" && supportsMysqlRoutineSyntaxDiagnostics(request.driverProfile) ? analyzeMysqlRoutineSyntax(sql, cachedStatements) : null,
    sqlServerRoutineDiagnostics: sqlServerRoutineRanges.map((range) => buildSqlServerRoutineSyntaxDiagnostics(range.sql, databaseType)),
  };
}

export interface SqlDiagnosticAnalysisResult {
  document?: ReturnType<typeof analyzeSqlDiagnosticDocument>;
  referenceAnalysis?: SqlReferenceAnalysis;
}

export function analyzeSqlDiagnostics(request: SqlDiagnosticAnalysisRequest): SqlDiagnosticAnalysisResult {
  if (request.referenceAnalysis) {
    return { referenceAnalysis: mergeSqlSemanticReferenceAnalysis(request.referenceAnalysis, buildSqlSemanticModel(request.sql, request.cursor, { databaseType: request.databaseType, dialect: request.dialect })) };
  }
  return { document: analyzeSqlDiagnosticDocument(request) };
}
