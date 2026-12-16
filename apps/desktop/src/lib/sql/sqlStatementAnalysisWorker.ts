import { analyzeSqlStatements, type SqlStatementAnalysisRequest } from "./sqlStatementAnalysis";
import { createSqlAnalysisWorker } from "./sqlAnalysisWorker";

/** Cap main-thread fallback fold parsing so an unavailable module worker never freezes on MB-scale SQL. */
export const STATEMENT_ANALYSIS_MAIN_THREAD_FOLD_MAX_LENGTH = 256 * 1024;

export function createSqlStatementAnalysisWorker() {
  return createSqlAnalysisWorker(
    () => new Worker(new URL("./sqlStatementAnalysis.worker.ts", import.meta.url), { type: "module" }),
    (request: SqlStatementAnalysisRequest) =>
      analyzeSqlStatements({
        ...request,
        includeFolds: request.includeFolds === true && request.sql.length <= STATEMENT_ANALYSIS_MAIN_THREAD_FOLD_MAX_LENGTH,
      }),
  );
}
