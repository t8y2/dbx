import { expect, it, vi } from "vitest";
import { createSqlLogReader } from "./sqlLogReader";

const { open, stat } = vi.hoisted(() => ({ open: vi.fn(), stat: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ open, stat }));

function fixture(start: Uint8Array) {
  const file = { bytes: start, ino: 1 };
  const close = vi.fn();
  stat.mockImplementation(async () => ({ isFile: true, size: file.bytes.length, ino: file.ino }));
  open.mockReset().mockImplementation(async () => {
    let offset = 0;
    return {
      async read(buffer: Uint8Array) {
        const chunk = file.bytes.subarray(offset, offset + buffer.length);
        buffer.set(chunk);
        offset += chunk.length;
        return chunk.length || null;
      },
      close,
    };
  });
  return { file, close, reader: createSqlLogReader("orders.log") };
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
