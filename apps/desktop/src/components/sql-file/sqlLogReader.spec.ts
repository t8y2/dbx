import { expect, it, vi } from "vitest";
import { createSqlLogReader } from "./sqlLogReader";

const { open, stat } = vi.hoisted(() => ({ open: vi.fn(), stat: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ open, stat, SeekMode: { Start: 0 } }));

function fixture(start: Uint8Array) {
  const file = { bytes: start, ino: 1, readLimit: Infinity };
  const close = vi.fn();
  const seek = vi.fn(async (position: number, _mode: number) => position);
  const reads: number[] = [];
  stat.mockImplementation(async () => ({ isFile: true, size: file.bytes.length, ino: file.ino }));
  open.mockReset().mockImplementation(async () => {
    let offset = 0;
    return {
      async seek(position: number, mode: number) {
        offset = await seek(position, mode);
        return offset;
      },
      async read(buffer: Uint8Array) {
        reads.push(buffer.length);
        const chunk = file.bytes.subarray(offset, offset + Math.min(file.readLimit, buffer.length));
        buffer.set(chunk);
        offset += chunk.length;
        return chunk.length || null;
      },
      close,
    };
  });
  return { file, close, seek, reads, reader: createSqlLogReader("orders.log") };
}
const bytes = (s: string) => new TextEncoder().encode(s);

it("streams appended UTF-8 without losing split characters, indentation or CRLF", async () => {
  const sql = "SELECT\r\n  '订单😀';\r\n";
  const { file, reader, close } = fixture(bytes(sql).slice(0, 12));
  expect((await reader.poll()).text).toBe("SELECT\r\n  '");
  file.bytes = bytes(sql);
  expect((await reader.poll()).text).toBe(sql);
  expect((await reader.poll()).text).toBe(sql);
  expect(open).toHaveBeenCalledExactlyOnceWith("orders.log", { read: true });
  await reader.close();
  expect(close).toHaveBeenCalledOnce();
});

it("restarts on truncation and rotation even at the same byte count", async () => {
  const { file, reader, close } = fixture(bytes("SELECT 1000;"));
  await reader.poll();
  file.bytes = bytes("SELECT 1;");
  expect((await reader.poll()).text).toBe("SELECT 1;");
  file.ino++;
  file.bytes = bytes("SELECT 2;");
  expect((await reader.poll()).text).toBe("SELECT 2;");
  expect(close).toHaveBeenCalledTimes(2);
  await reader.close();
});

it("bounds work per read and trims the retained tail on a line boundary", async () => {
  const { reader } = fixture(bytes("SELECT 1;\n".repeat(50000) + "SELECT 2;"));
  let result = await reader.poll();
  expect(result.more).toBe(true);
  while (result.more) result = await reader.poll();
  expect(result.text.length).toBeLessThanOrEqual(131072);
  expect(result.text.startsWith("SELECT 1;")).toBe(true);
  expect(result.text.endsWith("SELECT 2;")).toBe(true);
  expect(result.trimmed).toBe(true);
  await reader.close();
});

it("does not reopen after the viewer closes during a pending stat", async () => {
  const { reader } = fixture(bytes("SELECT 1;"));
  const pending = reader.poll();
  await reader.close();
  await pending;
  expect(open).not.toHaveBeenCalled();
});

it("rejects invalid UTF-8 instead of silently changing the log", async () => {
  const { reader, close } = fixture(Uint8Array.of(0xff));
  await expect(reader.poll()).rejects.toThrow();
  await reader.close();
  expect(close).toHaveBeenCalledOnce();
});

it("releases a handle returned after the user closes the viewer", async () => {
  const { reader, close } = fixture(bytes("SELECT 1;"));
  let resolveOpen!: (handle: unknown) => void;
  const read = vi.fn();
  open.mockImplementationOnce(() => new Promise((resolve) => (resolveOpen = resolve)));
  const pending = reader.poll();
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  await reader.close();
  resolveOpen({ read, close });
  await pending;
  expect(close).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
});

it("restarts when the same inode is truncated and grows past an unfinished UTF-8 character between polls", async () => {
  const { file, reader } = fixture(bytes("SELECT '旧';\n订").slice(0, -1));
  expect((await reader.poll()).text).toBe("SELECT '旧';\n");
  file.bytes = bytes("SELECT 'new order';\nSELECT '新';\n");
  expect(await reader.poll()).toEqual({ text: "SELECT 'new order';\nSELECT '新';\n", trimmed: false, more: false });
  await reader.close();
});

it.each([true, false])("checks more than the last newline after a small append (seek allowed: %s)", async (seekable) => {
  const { file, reader, seek } = fixture(bytes("a".repeat(256) + "old"));
  if (!seekable) seek.mockRejectedValue(new Error("fs.seek not allowed"));
  await reader.poll();
  file.bytes = bytes("a".repeat(256) + "old\n");
  await reader.poll();
  const replacement = "a".repeat(256) + "new\nSELECT 42;";
  file.bytes = bytes(replacement);
  expect((await reader.poll()).text).toBe(replacement);
  await reader.close();
});

it("starts close to the end of a large UTF-8 file without dropping characters that fit the display limit", async () => {
  const tail = "订".repeat(128 * 1024);
  const { reader, seek, reads } = fixture(bytes("old\n".repeat(500000) + "😀" + tail));
  let result = await reader.poll();
  for (let i = 0; i < 3 && result.more; i++) result = await reader.poll();
  expect(seek).toHaveBeenCalledWith(expect.any(Number), 0);
  expect(Math.max(...reads)).toBeLessThanOrEqual(128 * 1024);
  expect(result.more).toBe(false);
  expect(result.trimmed).toBe(true);
  expect(result.text === tail).toBe(true);
  await reader.close();
});

it("aligns the initial UTF-8 boundary even when the first reads return one byte each", async () => {
  const { file, reader } = fixture(bytes("old😀" + "订".repeat(128 * 1024)));
  file.readLimit = 1;
  for (let i = 0; i < 3; i++) expect((await reader.poll()).text).toBe("");
  file.readLimit = Infinity;
  expect((await reader.poll()).text.startsWith("订")).toBe(true);
  await reader.close();
});

it("keeps following and checking blocks when the host disallows seeking", async () => {
  const { file, reader, seek, close, reads } = fixture(bytes("old\n".repeat(120000)));
  seek.mockRejectedValue(new Error("fs.seek not allowed"));
  let result = await reader.poll();
  for (let i = 0; i < 4 && result.more; i++) result = await reader.poll();
  expect(result.more).toBe(false);
  expect(result.trimmed).toBe(true);
  file.bytes = bytes("old\n".repeat(120000) + "old end\n");
  expect((await reader.poll()).text.endsWith("old end\n")).toBe(true);
  file.bytes = bytes("new\n".repeat(120000) + "new end\nmore");
  result = await reader.poll();
  for (let i = 0; i < 4 && result.more; i++) result = await reader.poll();
  expect(result.text.endsWith("new end\nmore")).toBe(true);
  expect(Math.max(...reads)).toBeLessThanOrEqual(128 * 1024);
  expect(seek).toHaveBeenCalledOnce();
  await reader.close();
  expect(close).toHaveBeenCalledTimes(open.mock.calls.length);
});

it("reopens the path after a gap even if the new file has the same metadata", async () => {
  const { file, reader, close } = fixture(bytes("old"));
  await reader.poll();
  stat.mockRejectedValueOnce(new Error("missing"));
  await expect(reader.poll()).rejects.toThrow("missing");
  expect(close).toHaveBeenCalledOnce();
  file.bytes = bytes("new");
  expect((await reader.poll()).text).toBe("new");
  await reader.close();
});

it("reopens a stale handle at EOF when the path reports more bytes", async () => {
  const { file, reader, close } = fixture(bytes("old"));
  await reader.poll();
  stat.mockResolvedValueOnce({ isFile: true, ino: 1, size: 7 });
  expect(await reader.poll()).toEqual({ text: "old", trimmed: false, more: false });
  expect(close).toHaveBeenCalledOnce();
  file.bytes = bytes("new log");
  expect((await reader.poll()).text).toBe("new log");
  await reader.close();
});
