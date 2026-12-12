import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cancelTableExport, startQueryResultExport, startTableExport } from "../http";

const fetchMock = vi.fn();
const anchor = { href: "", click: vi.fn() };
const close = vi.fn();
let streamUrl: string;
let open: () => void;
let done: (exportId: string, generation: string) => void;

class MockEvents {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = close;

  constructor(url: string) {
    streamUrl = url;
    open = () => this.onopen?.();
    done = (exportId, generation) => this.onmessage?.({ data: JSON.stringify({ exportId, generation, status: "Done", rowsExported: 1, totalRows: 1 }) });
  }
}

beforeEach(() => {
  fetchMock.mockReset();
  close.mockReset();
  anchor.click.mockReset();
  anchor.href = "";
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", MockEvents);
  vi.stubGlobal("document", { createElement: () => anchor });
});

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["table", startTableExport],
  ["query-result", startQueryResultExport],
] as const)("only downloads %s results from the acknowledged task generation", async (kind, start) => {
  let respond!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
  const progress = vi.fn();
  const completion = start({ exportId: "same-id" } as never, progress);
  expect(streamUrl).toContain(`/api/export/${kind}/progress/same-id`);
  expect(fetchMock).not.toHaveBeenCalled();
  open();
  done("same-id", "earlier");
  expect(anchor.click).not.toHaveBeenCalled();
  respond(Response.json({ exportId: "same-id", generation: "current" }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
  done("same-id", "current");
  await expect(completion).resolves.toMatchObject({ status: "Done" });
  expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ generation: "current" }));
  expect(anchor.href).toContain(`/api/export/${kind}/download/same-id?generation=current`);
  expect(anchor.click).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("ignores replayed completion and does not cancel a denied table export", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
  const progress = vi.fn();
  const completion = startTableExport({ exportId: "denied" } as never, progress);
  open();
  const cancellation = cancelTableExport("denied");
  done("denied", "other-task");
  respond(Response.json({ error: "already exists" }, { status: 409 }));
  await expect(completion).rejects.toBeDefined();
  await cancellation;
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("does not send cancellation before the server acknowledges an export generation", async () => {
  let respond!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve))).mockResolvedValueOnce(Response.json({ cancelled: true }));
  const completion = startTableExport({ exportId: "accepted" } as never, vi.fn());
  open();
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
  open();
  const cancellation = cancelTableExport("missing");
  done("missing", "stale");

  await expect(completion).rejects.toThrow("did not return a task generation");
  await cancellation;
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(progress).not.toHaveBeenCalled();
  expect(anchor.click).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
