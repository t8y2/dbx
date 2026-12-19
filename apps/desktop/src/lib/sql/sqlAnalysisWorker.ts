import type { Text } from "@codemirror/state";
import { SqlDocumentSender } from "./sqlWorkerDocument";

// Keep incremental parsing warm across typing pauses, but not while the user
// is reading results. Each worker owns a separate document and parser heap.
export const SQL_ANALYSIS_WORKER_IDLE_MS = 15_000;

export interface SqlAnalysisWorker<Input, Result> {
  analyze: (input: Input, fallback?: () => Result, doc?: Text) => Promise<Result | null>;
  cancel: () => void;
  dispose: () => void;
}

export function createSqlAnalysisWorker<Input, Result>(createWorker: () => Worker, analyzeLocally: (input: Input) => Result): SqlAnalysisWorker<Input, Result> {
  interface Request {
    id: number;
    input: Input;
    fallback: () => Result;
    resolve: (result: Result | null) => void;
    cancelled: boolean;
    doc?: Text;
  }

  const sender = new SqlDocumentSender();
  let worker: Worker | null = null;
  let unavailable = typeof Worker === "undefined";
  let nextId = 0;
  let active: Request | null = null;
  let queued: Request | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  function cancelIdleRelease() {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  function releaseWorker() {
    cancelIdleRelease();
    // A replacement has no revision to which we could apply an edit delta.
    sender.reset();
    worker?.terminate();
    worker = null;
  }

  function fallback(request: Request) {
    if (request.cancelled) return;
    try {
      request.resolve(request.fallback());
    } catch {
      request.resolve(null);
    }
  }

  function finish(result: Result | null) {
    active?.resolve(result);
    active = null;
    const next = queued;
    queued = null;
    if (next) start(next);
    else if (worker) idleTimer = setTimeout(releaseWorker, SQL_ANALYSIS_WORKER_IDLE_MS);
  }

  function fail() {
    releaseWorker();
    unavailable = true;
    if (active && !queued) fallback(active);
    finish(null);
  }

  function start(request: Request) {
    if (unavailable) {
      fallback(request);
      return;
    }
    cancelIdleRelease();
    active = request;
    try {
      if (!worker) {
        const currentWorker = createWorker();
        worker = currentWorker;
        worker.onmessage = (event: MessageEvent<{ id: number; result?: Result; error?: string }>) => {
          if (worker !== currentWorker || event.data.id !== active?.id) return;
          if (event.data.error) {
            sender.reset();
            if (!queued) fallback(active);
          }
          finish(event.data.result ?? null);
        };
        worker.onerror = worker.onmessageerror = () => {
          if (worker === currentWorker) fail();
        };
      }
      worker.postMessage(sender.encode(request.id, request.input, request.doc));
    } catch {
      fail();
    }
  }

  function cancel() {
    if (active) {
      active.cancelled = true;
      active.resolve(null);
    }
    queued?.resolve(null);
    queued = null;
  }

  return {
    analyze(input, localFallback = () => analyzeLocally(input), doc) {
      cancel();
      return new Promise((resolve) => {
        const request = { id: ++nextId, input, doc, fallback: localFallback, resolve, cancelled: false };
        if (active) queued = request;
        else start(request);
      });
    },
    cancel,
    dispose() {
      cancel();
      releaseWorker();
      active = null;
    },
  };
}
