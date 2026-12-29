import { SqlCompletionAnalysisEngine, type SqlCompletionAnalysisRequest } from "./sqlCompletionAnalysis";

import { SqlWorkerDocument, type SqlWorkerMessage } from "./sqlWorkerDocument";
const document = new SqlWorkerDocument();

const engine = new SqlCompletionAnalysisEngine();

self.onmessage = (event: MessageEvent<SqlWorkerMessage<SqlCompletionAnalysisRequest>>) => {
  try {
    const { input, changes, doc } = document.receive(event.data);
    self.postMessage({ id: event.data.id, result: engine.analyze(input, changes, doc) });
  } catch (error) {
    self.postMessage({ id: event.data.id, error: error instanceof Error ? error.message : String(error) });
  }
};
