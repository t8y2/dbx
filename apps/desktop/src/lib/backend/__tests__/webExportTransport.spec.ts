import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { translateBackendError } from "@/i18n/backend-errors";
import { CSV_GBK_ERROR, csvBlob } from "@/lib/export/csvEncoding";
import { cancelDatabaseExport, cancelTableExport, exportDatabaseSql, exportQueryResultCsv, queryResultExportFileUrl, startQueryResultExport, startTableExport } from "../http";

const fetchMock = vi.fn();
const anchor = { href: "", click: vi.fn() };
const close = vi.fn();
let streamUrl: string;
let done: (exportId: string, generation: string) => void;
let currentStream: () => MockEvents;

class MockEvents {
  static readonly CONNECTING = 0;
  readyState = MockEvents.CONNECTING;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = close;

  constructor(url: string) {
    streamUrl = url;
    currentStream = () => this;
    done = (exportId, generation) => this.onmessage?.({ data: JSON.stringify({ exportId, generation, status: "Done", rowsExported: 1, totalRows: 1 }) });
  }
}

beforeEach(() => {
  streamUrl = "";
  fetchMock.mockReset();
  close.mockReset();
  anchor.click.mockReset();
  anchor.href = "";
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", MockEvents);
  vi.stubGlobal("document", { createElement: () => anchor });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("GBK 特殊字符与后端一致，编码失败能识别带写入上下文的错误", async () => {
  const bytes = await csvBlob("€　\uE78D", "gbk").arrayBuffer();
  expect(new Uint8Array(bytes)).toEqual(Uint8Array.of(0x80, 0xa1, 0xa1, 0xa6, 0xd9));
  expect(() => csvBlob("\uE5E5", "gbk")).toThrow(CSV_GBK_ERROR);
  expect(translateBackendError((key) => key, new Error(CSV_GBK_ERROR))).toBe("settings.csvGbkError");
  expect(translateBackendError((key) => key, `Failed to flush text export file: ${CSV_GBK_ERROR}`)).toBe("settings.csvGbkError");
});

it("在浏览器内按指定编码生成 CSV，无法转换时不触发下载", async () => {
  const files: Blob[] = [];
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL(blob: Blob) {
        return String(files.push(blob));
      }
      static revokeObjectURL() {}
    },
  );
  for (const encoding of [undefined, "utf8", "gbk"] as const) {
    await exportQueryResultCsv("test.csv", ["中", "x"], [["文", null]], "necessary", "", encoding);
  }
  const bytes = await Promise.all(files.map(async (blob) => new Uint8Array(await blob.arrayBuffer())));
  expect(bytes[0]).toEqual(new TextEncoder().encode("\uFEFF中,x\n文,"));
  expect(bytes[1]).toEqual(new TextEncoder().encode("中,x\n文,"));
  expect(bytes[2]).toEqual(Uint8Array.of(0xd6, 0xd0, 44, 120, 10, 0xce, 0xc4, 44));
  expect(files[2].type).toBe("text/csv;charset=gbk");
  await expect(exportQueryResultCsv("test.csv", ["x"], [["😀"]], "all", "", "gbk")).rejects.toThrow(/GBK.*UTF-8/);
  expect(anchor.click).toHaveBeenCalledTimes(3);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("binds database progress, cancellation and the single download to the accepted generation", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ exportId: "db", generation: "current" })).mockResolvedValueOnce(Response.json({ cancelled: false }));
  const progress = vi.fn();
  const completion = exportDatabaseSql({ exportId: "db" } as never, progress);
  await cancelDatabaseExport("db");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ exportId: "db", generation: "current" });
  expect(streamUrl).toContain("/api/export/database/progress/db?generation=current");
  done("db", "previous");
  expect(progress).not.toHaveBeenCalled();
  done("db", "current");
  await completion;
  done("db", "current");
  expect(anchor.href).toContain("/api/export/database/download/db?generation=current");
  expect(anchor.click).toHaveBeenCalledOnce();
  await cancelDatabaseExport("db");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("recovers database progress on the same subscription after transient SSE disconnects", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ generation: "current" }));
  const progress = vi.fn();
  const completion = exportDatabaseSql({ exportId: "db" } as never, progress);
  await vi.waitFor(() => expect(streamUrl).toContain("generation=current"));
  vi.useFakeTimers();
  currentStream().onerror?.();
  vi.advanceTimersByTime(90_000);
  currentStream().onmessage?.({ data: JSON.stringify({ exportId: "db", generation: "current", status: "Running" }) });
  vi.advanceTimersByTime(180_000);
  expect(close).not.toHaveBeenCalled();

  currentStream().onerror?.();
  done("db", "previous");
  done("db", "current");
  await completion;
  expect(vi.getTimerCount()).toBe(0);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(progress).toHaveBeenCalledTimes(2);
});

it("bounds a continuous outage even if retries deliver stale events", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ generation: "current" }));
  const completion = exportDatabaseSql({ exportId: "db" } as never, vi.fn());
  await vi.waitFor(() => expect(streamUrl).toContain("generation=current"));
  vi.useFakeTimers();
  currentStream().onerror?.();
  vi.advanceTimersByTime(90_000);
  currentStream().onerror?.();
  done("db", "previous");
  vi.advanceTimersByTime(30_000);
  await expect(completion).rejects.toThrow("may still be running");
  done("db", "current");
  expect(close).toHaveBeenCalledOnce();
  expect(anchor.click).not.toHaveBeenCalled();
});

it("releases the database export immediately when EventSource stops retrying", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ generation: "current" }));
  const completion = exportDatabaseSql({ exportId: "db" } as never, vi.fn());
  await vi.waitFor(() => expect(streamUrl).toContain("generation=current"));
  currentStream().onerror?.();
  currentStream().readyState = 2;
  currentStream().onerror?.();
  await expect(completion).rejects.toThrow("Export SSE connection failed");
  await cancelDatabaseExport("db");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(anchor.click).not.toHaveBeenCalled();
});

it("only downloads table exports from the acknowledged task generation", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
  const progress = vi.fn();
  const completion = startTableExport({ exportId: "same-id" } as never, progress);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(streamUrl).toBe("");
  respond(Response.json({ exportId: "same-id", generation: "current" }));
  await vi.waitFor(() => expect(streamUrl).toContain("/api/export/table/progress/same-id?generation=current"));
  done("same-id", "earlier");
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
  done("same-id", "current");
  await expect(completion).resolves.toMatchObject({ status: "Done" });
  expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ generation: "current" }));
  expect(anchor.href).toContain("/api/export/table/download/same-id?generation=current");
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("polls the accepted query export and waits for a manual download", async () => {
  const exportId = "query result#1";
  fetchMock.mockResolvedValueOnce(Response.json({ exportId, generation: "current" })).mockResolvedValueOnce(Response.json({ exportId, generation: "current", status: "Done", rowsExported: 1, totalRows: 1 }));
  const progress = vi.fn();

  await expect(startQueryResultExport({ exportId } as never, progress)).resolves.toMatchObject({
    status: "Done",
    webQueryResultDownloadGeneration: "current",
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1][0]).toContain("/api/export/query-result/status/query%20result%231?generation=current");
  expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ webQueryResultDownloadGeneration: "current" }));
  expect(queryResultExportFileUrl(exportId, "current")).toBe("/api/export/query-result/download/query%20result%231?generation=current");
  expect(streamUrl).toBe("");
  expect(anchor.click).not.toHaveBeenCalled();
});

it("rejects stale query export progress without advertising a download", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ exportId: "same-id", generation: "current" })).mockResolvedValueOnce(Response.json({ exportId: "same-id", generation: "earlier", status: "Done" }));
  const progress = vi.fn();

  await expect(startQueryResultExport({ exportId: "same-id" } as never, progress)).rejects.toThrow("progress does not match");
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
});

it("does not subscribe to or cancel a denied table export", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
  const progress = vi.fn();
  const completion = startTableExport({ exportId: "denied" } as never, progress);
  const cancellation = cancelTableExport("denied");
  respond(Response.json({ error: "already exists" }, { status: 409 }));
  await expect(completion).rejects.toBeDefined();
  await cancellation;
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("does not send cancellation before the server acknowledges an export generation", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve))).mockResolvedValueOnce(Response.json({ cancelled: true }));
  const completion = startTableExport({ exportId: "accepted" } as never, vi.fn());
  const cancellation = cancelTableExport("accepted");
  expect(fetchMock).toHaveBeenCalledOnce();

  const generation = "e21bdd3a-12f6-4dc6-8555-76fedbe7e30b";
  respond(Response.json({ exportId: "accepted", generation }));
  await cancellation;
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1][0]).toContain("/api/export/table/cancel");
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ exportId: "accepted", generation });
  done("accepted", generation);
  await completion;
});

it("rejects a start response without a generation and leaves the download unclaimed", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ exportId: "missing" }));
  const progress = vi.fn();
  const completion = startTableExport({ exportId: "missing" } as never, progress);
  const cancellation = cancelTableExport("missing");

  await expect(completion).rejects.toThrow("did not return a task generation");
  await cancellation;
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
