import { analyzeSqlDiagnostics, type SqlDiagnosticAnalysisRequest } from "./sqlDiagnosticAnalysis";

import { SqlWorkerDocument, type SqlWorkerMessage } from "./sqlWorkerDocument";

const document = new SqlWorkerDocument();
self.onmessage = (event: MessageEvent<SqlWorkerMessage<SqlDiagnosticAnalysisRequest>>) => {
  try {
    const message = event.data;
    // References carry only the statement being analyzed, not the editor document.
    const input = !("delta" in message) && message.input.referenceAnalysis ? message.input : document.receive(message).input;
    self.postMessage({ id: message.id, result: analyzeSqlDiagnostics(input) });
  } catch (error) {
    self.postMessage({ id: event.data.id, error: error instanceof Error ? error.message : String(error) });
  }
};
