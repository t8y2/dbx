import { SqlStatementAnalysisEngine, type SqlStatementAnalysisRequest } from "./sqlStatementAnalysis";
import { SqlWorkerDocument, type SqlWorkerMessage } from "./sqlWorkerDocument";

const engine = new SqlStatementAnalysisEngine();
const document = new SqlWorkerDocument();

self.onmessage = (event: MessageEvent<SqlWorkerMessage<SqlStatementAnalysisRequest>>) => {
  try {
    const { input, doc, changes } = document.receive(event.data);
    self.postMessage({ id: event.data.id, result: engine.analyze(input, doc, changes) });
  } catch (error) {
    self.postMessage({ id: event.data.id, error: error instanceof Error ? error.message : String(error) });
  }
};
