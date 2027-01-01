import { open, stat, type FileHandle, type FileInfo } from "@tauri-apps/plugin-fs";

const READ_BYTES = 128 * 1024;
const MAX_LOG_CHARS = 128 * 1024;

export function createSqlLogReader(path: string) {
  let file: FileHandle | undefined;
  let previous: FileInfo | undefined;
  let decoder = new TextDecoder("utf-8", { fatal: true });
  let offset = 0;
  let text = "";
  let trimmed = false;
  let closed = false;

  async function close() {
    closed = true;
    await file?.close();
    file = undefined;
  }

  async function poll() {
    const info = await stat(path);
    if (!info.isFile) throw new Error("Not a regular file");
    const rotated = previous && (info.ino !== previous.ino || info.dev !== previous.dev || info.birthtime?.getTime() !== previous.birthtime?.getTime());
    const rewritten = previous && info.size === previous.size && info.mtime?.getTime() !== previous.mtime?.getTime();
    if (file && previous && (rotated || rewritten || info.size < previous.size)) {
      const old = file;
      file = undefined;
      await old.close();
      offset = 0;
      text = "";
      trimmed = false;
      decoder = new TextDecoder("utf-8", { fatal: true });
    }
    previous = info;
    if (!closed && !file) {
      file = await open(path, { read: true });
      if (closed) await close();
    }
    if (file && !closed && info.size > offset) {
      const buffer = new Uint8Array(Math.min(READ_BYTES, info.size - offset));
      const count = await file.read(buffer);
      if (count) {
        offset += count;
        // 一次追加可能只写了半个汉字，后续字节到达时继续解码。
        text += decoder.decode(buffer.subarray(0, count), { stream: true });
        if (text.length > MAX_LOG_CHARS) {
          const start = text.length - MAX_LOG_CHARS;
          const newline = text.indexOf("\n", start - 1);
          const boundary = newline >= 0 && newline < text.length - 1 ? newline + 1 : start;
          text = text.slice(boundary + (/^[\uDC00-\uDFFF]$/.test(text[boundary]) ? 1 : 0));
          trimmed = true;
        }
      }
      return { text, trimmed, more: !!count && offset < info.size };
    }
    return { text, trimmed, more: false };
  }

  return { poll, close };
}
