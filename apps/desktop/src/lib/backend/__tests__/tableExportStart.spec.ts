import { afterEach, describe, expect, it, vi } from "vitest";
import { startTableExport } from "@/lib/backend/http";
import type { TableExportRequest } from "@/lib/backend/tauri";
import { tableCsvExportOptions } from "@/lib/export/tableCsvExportOptions";

const request: TableExportRequest = {
  exportId: "export-1",
  connectionId: "local",
  database: "test",
  tableName: "orders",
  filePath: "orders.csv",
  format: "csv",
  ...tableCsvExportOptions({ csvEncoding: "gbk", csvQuoteMode: "necessary", csvLongIntegerAsText: true, csvNullMode: "empty" }),
};

describe("web table export", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["Done", "Error", "Cancelled"] as const)("starts before opening the progress stream and handles an immediate %s", async (status) => {
    const post = vi.fn().mockResolvedValue(Response.json({ exportId: request.exportId, generation: "current" }));
    vi.stubGlobal("fetch", post);
    const link = { href: "", click: vi.fn() };
    vi.stubGlobal("document", { createElement: () => link });

    const streams: ProgressStream[] = [];
    class ProgressStream {
      close = vi.fn();
      onmessage?: (event: { data: string }) => void;
      constructor(readonly url: string) {
        streams.push(this);
      }
    }
    vi.stubGlobal("EventSource", ProgressStream);

    const onProgress = vi.fn();
    const result = startTableExport(request, onProgress);
    expect(post).toHaveBeenCalledWith("/api/export/table", expect.objectContaining({ method: "POST", body: JSON.stringify({ request }) }));
    expect(JSON.parse(post.mock.calls[0]![1].body).request).toMatchObject({ csvEncoding: "gbk", csvQuoteMode: "necessaryExcel", nullLiteral: "" });
    expect(streams).toHaveLength(0);
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    const [source] = streams;
    expect(source.url).toBe("/api/export/table/progress/export-1?generation=current");

    const progress = { exportId: request.exportId, generation: "current", tableName: request.tableName, status, rowsExported: 12, totalRows: 12, errorMessage: status === "Error" ? "export interrupted" : undefined };
    source.onmessage?.({ data: JSON.stringify(progress) });
    if (status === "Error") {
      await expect(result).rejects.toThrow("export interrupted");
    } else {
      await expect(result).resolves.toEqual(progress);
    }
    expect(post).toHaveBeenCalledOnce();
    expect(onProgress).toHaveBeenCalledWith(progress);
    expect(source.close).toHaveBeenCalledOnce();
    expect(link.click).toHaveBeenCalledTimes(status === "Done" ? 1 : 0);
    if (status === "Done") expect(link.href).toBe("/api/export/table/download/export-1?generation=current");
  });

  it("does not subscribe when the server rejects the export", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ message: "rejected" }, { status: 400 })));
    const stream = vi.fn();
    vi.stubGlobal("EventSource", stream);
    await expect(startTableExport(request, vi.fn())).rejects.toThrow("rejected");
    expect(stream).not.toHaveBeenCalled();
  });
});
