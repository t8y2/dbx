import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { recordSqlDocumentChange, SqlDocumentSender, SqlWorkerDocument } from "@/lib/sql/sqlWorkerDocument";
import { createSqlAnalysisWorker, SQL_ANALYSIS_WORKER_IDLE_MS } from "@/lib/sql/sqlAnalysisWorker";

class ControlledWorker {
  onmessage: Worker["onmessage"] = null;
  onerror: Worker["onerror"] = null;
  onmessageerror: Worker["onmessageerror"] = null;
  postMessage = vi.fn();
  terminate = vi.fn();

  reply(id: number, result: string) {
    this.onmessage?.call(this as unknown as Worker, { data: { id, result } } as MessageEvent);
  }

  fail() {
    this.onerror?.call(this as unknown as Worker, {} as ErrorEvent);
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function harness() {
  vi.stubGlobal("Worker", ControlledWorker);
  const worker = new ControlledWorker();
  const create = vi.fn(() => worker as unknown as Worker);
  const fallback = vi.fn((input: string) => `fallback:${input}`);
  const service = createSqlAnalysisWorker(create, fallback);
  return { worker, create, fallback, service };
}

describe("SQL background analysis scheduling", () => {
  it("restarts from a full snapshot after idle release and resumes sending deltas", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", ControlledWorker);
    const first = new ControlledWorker();
    const replacement = new ControlledWorker();
    const create = vi.fn(() => replacement as unknown as Worker).mockReturnValueOnce(first as unknown as Worker);
    const service = createSqlAnalysisWorker(create, (input: { sql: string }) => input.sql);
    const state = EditorState.create({ doc: "SELECT 1" });
    const edit = state.update({ changes: { from: state.doc.length, insert: ";" } });
    recordSqlDocumentChange(state.doc, edit.newDoc, edit.changes);
    const initial = service.analyze({ sql: "SELECT 1" }, undefined, state.doc);
    first.reply(1, "first");
    await expect(initial).resolves.toBe("first");
    vi.advanceTimersByTime(SQL_ANALYSIS_WORKER_IDLE_MS);
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();

    const resumed = service.analyze({ sql: "SELECT 1;" }, undefined, edit.newDoc);
    expect(replacement.postMessage).toHaveBeenCalledWith({ id: 2, input: { sql: "SELECT 1;" } });
    first.fail();
    first.reply(2, "obsolete");
    replacement.reply(2, "resumed");
    await expect(resumed).resolves.toBe("resumed");
    const next = service.analyze({ sql: "SELECT 1;" }, undefined, edit.newDoc);
    expect(replacement.postMessage.mock.calls[1][0].delta.base).toBe(2);
    replacement.reply(3, "next");
    await expect(next).resolves.toBe("next");
    service.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(replacement.terminate).toHaveBeenCalledOnce();
  });

  it("measures idle time only after all running and queued work has finished", async () => {
    vi.useFakeTimers();
    const { worker, service, create } = harness();
    const initial = service.analyze("initial");
    worker.reply(1, "initial");
    vi.advanceTimersByTime(SQL_ANALYSIS_WORKER_IDLE_MS - 1);
    const running = service.analyze("running");
    const queued = service.analyze("queued");
    vi.advanceTimersByTime(SQL_ANALYSIS_WORKER_IDLE_MS);
    worker.reply(2, "cancelled");
    vi.advanceTimersByTime(SQL_ANALYSIS_WORKER_IDLE_MS);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.reply(3, "latest");
    expect(await Promise.all([initial, running, queued])).toEqual(["initial", null, "latest"]);
    expect(create).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(SQL_ANALYSIS_WORKER_IDLE_MS);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("does not run analysis on the UI thread and reuses the worker", async () => {
    const { worker, create, fallback, service } = harness();
    const first = service.analyze("first");
    expect(fallback).not.toHaveBeenCalled();
    worker.reply(1, "first result");
    await expect(first).resolves.toBe("first result");
    const second = service.analyze("second");
    worker.reply(2, "second result");
    await expect(second).resolves.toBe("second result");
    expect(create).toHaveBeenCalledTimes(1);
    service.dispose();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("keeps at most the running request and the newest queued edit", async () => {
    const { worker, fallback, service } = harness();
    const first = service.analyze("first");
    const second = service.analyze("second");
    const third = service.analyze("third");
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBeNull();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    worker.reply(1, "obsolete");
    expect(worker.postMessage).toHaveBeenLastCalledWith({ id: 3, input: "third" });
    worker.reply(2, "out of order");
    worker.reply(3, "current");
    await expect(third).resolves.toBe("current");
    expect(fallback).not.toHaveBeenCalled();
    service.dispose();
  });

  it("settles both requests when cancelled without losing the warm worker", async () => {
    const { worker, create, service } = harness();
    const first = service.analyze("first");
    const second = service.analyze("second");
    service.cancel();
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBeNull();
    worker.reply(1, "obsolete");
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    const next = service.analyze("next");
    worker.reply(3, "next result");
    await expect(next).resolves.toBe("next result");
    expect(create).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it("ignores late events after disposal", async () => {
    const { worker, service, fallback } = harness();
    const pending = service.analyze("pending");
    service.dispose();
    worker.reply(1, "late");
    worker.fail();
    await expect(pending).resolves.toBeNull();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back only for the newest request when a worker fails", async () => {
    const { worker, service, fallback } = harness();
    const first = service.analyze("first");
    const latest = service.analyze("latest");
    worker.fail();
    await expect(first).resolves.toBeNull();
    await expect(latest).resolves.toBe("fallback:latest");
    expect(fallback.mock.calls).toEqual([["latest"]]);
    await expect(service.analyze("next")).resolves.toBe("fallback:next");
  });

  it("preserves functionality when worker construction or message cloning fails", async () => {
    const { worker, service, fallback } = harness();
    worker.postMessage.mockImplementation(() => {
      throw new Error("clone failed");
    });
    await expect(service.analyze("clone")).resolves.toBe("fallback:clone");
    const unavailable = createSqlAnalysisWorker(() => {
      throw new Error("blocked by CSP");
    }, fallback);
    await expect(unavailable.analyze("CSP")).resolves.toBe("fallback:CSP");
  });

  it("uses the caller's editor-aware fallback and handles its exceptions", async () => {
    vi.stubGlobal("Worker", undefined);
    const create = vi.fn();
    const service = createSqlAnalysisWorker<string, string>(create, () => "default");
    await expect(service.analyze("SQL", () => "editor state")).resolves.toBe("editor state");
    await expect(
      service.analyze("invalid", () => {
        throw new Error("invalid");
      }),
    ).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
});

it("sends edits relative to the last posted version even when a queued request was replaced", async () => {
  const { worker } = harness();
  const service = createSqlAnalysisWorker(
    () => worker as unknown as Worker,
    (input: { sql: string }) => input.sql,
  );
  const receiver = new SqlWorkerDocument();
  const first = EditorState.create({ doc: "SELECT 1;\n".repeat(5000) });
  const second = first.update({ changes: { from: 0, insert: "-- comment\n" } });
  const third = second.state.update({ changes: { from: second.newDoc.length, insert: "SELECT '中文😄';" } });
  recordSqlDocumentChange(first.doc, second.newDoc, second.changes);
  recordSqlDocumentChange(second.newDoc, third.newDoc, third.changes);
  const request = (state: EditorState) => service.analyze({ sql: state.doc.toString() }, undefined, state.doc);
  const pending = [request(first), request(second.state), request(third.state)];
  receiver.receive(worker.postMessage.mock.calls[0][0]);
  worker.reply(1, "stale");
  const message = worker.postMessage.mock.calls[1][0];
  expect(message.delta.base).toBe(1);
  expect(message.input).not.toHaveProperty("sql");
  expect(receiver.receive(message).doc.eq(third.newDoc)).toBe(true);
  expect(() => receiver.receive(message)).toThrow(/revision/);
  worker.reply(3, "latest");
  expect(await Promise.all(pending)).toEqual([null, null, "latest"]);
  service.dispose();
});

it("resynchronizes after a tab swap, a masked statement or a reset", () => {
  const sender = new SqlDocumentSender();
  const receiver = new SqlWorkerDocument();
  const first = EditorState.create({ doc: "SELECT 1" }).doc;
  const other = EditorState.create({ doc: "SELECT 2" }).doc;
  receiver.receive(sender.encode(1, { sql: first.toString() }, first));
  const swapped = sender.encode(2, { sql: other.toString() }, other);
  expect(swapped).not.toHaveProperty("delta");
  expect(receiver.receive(swapped).doc.eq(other)).toBe(true);
  expect(receiver.receive(sender.encode(3, { sql: other.toString() }, other)).changes?.empty).toBe(true);
  expect(sender.encode(4, { sql: "SELECT ?" }, other)).not.toHaveProperty("delta");
  expect(sender.encode(5, { sql: other.toString() }, other)).not.toHaveProperty("delta");
  sender.reset();
  expect(sender.encode(6, { sql: other.toString() }, other)).not.toHaveProperty("delta");
});
