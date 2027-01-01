import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

function decodeUtf8Base64Json(header: string): unknown {
  const binary = atob(header);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

describe("Excel attachment binary transport", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.invoke.mockReset();
  });

  it("sends raw binary ArrayBuffer + base64 UTF-8 metadata header over Tauri IPC for File inputs", async () => {
    const sampleResponse = {
      name: "销售报表.xlsx",
      content: "Sheet: Sales\nid\n1",
      truncated: false,
      sizeBytes: 4,
      sheetNames: ["Sales"],
      hasPictures: false,
      pictureCount: 0,
      hasCharts: false,
      images: [],
    };
    mocks.invoke.mockResolvedValue(sampleResponse);

    const { parseAiExcelAttachment } = await import("@/lib/backend/tauri");
    const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "销售报表.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    const result = await parseAiExcelAttachment({ name: file.name, file, maxChars: 12_000 });
    expect(result).toEqual(sampleResponse);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    const [command, body, options] = mocks.invoke.mock.calls[0]!;
    expect(command).toBe("parse_ai_excel_attachment");
    expect(body).toBeInstanceOf(ArrayBuffer);
    expect(Array.isArray(body)).toBe(false);
    expect(Array.from(new Uint8Array(body as ArrayBuffer))).toEqual([0x50, 0x4b, 0x03, 0x04]);

    const header = new Headers(options?.headers).get("x-dbx-excel-attachment");
    expect(header).toBeTruthy();
    expect(decodeUtf8Base64Json(header!)).toEqual({ name: "销售报表.xlsx", maxChars: 12_000 });
  });

  it("passes Uint8Array directly over Tauri IPC and keeps JSON path requests 2-arg", async () => {
    mocks.invoke.mockResolvedValue({
      name: "disk.xlsx",
      content: "Sheet: S1\n1",
      truncated: false,
      sizeBytes: 4,
      sheetNames: ["S1"],
      hasPictures: false,
      pictureCount: 0,
      hasCharts: false,
      images: [],
    });

    const { parseAiExcelAttachment } = await import("@/lib/backend/tauri");

    const rawBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]);
    await parseAiExcelAttachment({ name: "legacy.xls", bytes: rawBytes, maxChars: 8_000 });
    const [, passedBytes, options] = mocks.invoke.mock.calls[0]!;
    expect(passedBytes).toBe(rawBytes);
    expect(decodeUtf8Base64Json(new Headers(options?.headers).get("x-dbx-excel-attachment")!)).toEqual({
      name: "legacy.xls",
      maxChars: 8_000,
    });

    await parseAiExcelAttachment({ name: "disk.xlsx", path: "/tmp/disk.xlsx", maxChars: 12_000 });
    expect(mocks.invoke).toHaveBeenLastCalledWith("parse_ai_excel_attachment", {
      request: { name: "disk.xlsx", path: "/tmp/disk.xlsx", maxChars: 12_000 },
    });
  });

  it("streams File directly in multipart FormData over HTTP without copying into number[]", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            name: "report.xlsx",
            content: "Sheet: S1\n1",
            truncated: false,
            sizeBytes: 4,
            sheetNames: ["S1"],
            hasPictures: false,
            pictureCount: 0,
            hasCharts: false,
            images: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const { parseAiExcelAttachment } = await import("@/lib/backend/http");
      const file = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "report.xlsx");
      const arrayBufferSpy = vi.spyOn(file, "arrayBuffer");

      await parseAiExcelAttachment({ name: file.name, file, maxChars: 12_000 });
      expect(arrayBufferSpy).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0]!;
      expect(init.method).toBe("POST");
      expect(init.body).toBeInstanceOf(FormData);
      const formData = init.body as FormData;
      const uploaded = formData.get("file");
      expect(uploaded).toBeInstanceOf(File);
      expect((uploaded as File).name).toBe("report.xlsx");
      expect((uploaded as File).size).toBe(4);
      expect(formData.get("name")).toBe("report.xlsx");
      expect(formData.get("maxChars")).toBe("12000");

      await parseAiExcelAttachment({ name: "raw.xlsx", bytes: new Uint8Array([1, 2, 3]), maxChars: 4_000 });
      const formDataBytes = fetchMock.mock.calls[1]![1].body as FormData;
      expect(formDataBytes.get("file")).toBeInstanceOf(Blob);
      expect(formDataBytes.get("maxChars")).toBe("4000");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
