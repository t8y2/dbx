import { open, SeekMode, stat, type FileHandle, type FileInfo } from "@tauri-apps/plugin-fs";

const READ_BYTES = 128 * 1024;
const MAX_LOG_CHARS = 128 * 1024;
const CHECK_BYTES = 64;
// 每个 UTF-16 码元最多对应三个 UTF-8 字节，末尾可能还有一个未写完的字符。
const TAIL_BYTES = MAX_LOG_CHARS * 3 + 3;

export class InvalidSqlLogError extends Error {}

export function createSqlLogReader(path: string) {
  let file: FileHandle | undefined;
  let previous: FileInfo | undefined;
  let decoder = new TextDecoder("utf-8", { fatal: true });
  let offset = 0;
  let leadingBytes = 0;
  let text = "";
  let trimmed = false;
  let closed = false;
  let tail: number[] = [];
  let seekable = true;
  let verifier: FileHandle | undefined;
  let lastRead = 0;

  async function release() {
    const handles = [file, verifier];
    file = undefined;
    verifier = undefined;
    await Promise.all(handles.map((handle) => handle?.close()));
  }

  async function close() {
    closed = true;
    await release();
  }

  async function seek(handle: FileHandle, position: number) {
    if (!seekable) return false;
    try {
      await handle.seek(position, SeekMode.Start);
      return true;
    } catch (e) {
      if (!/not allowed|denied|not permitted|forbidden/i.test(String(e))) throw e;
      seekable = false;
      return false;
    }
  }

  async function matchesTail(handle: FileHandle) {
    // 同一文件截断后可能在两次轮询间长过原位置，必须比对包含未解码字符的原始字节。
    const positioned = await seek(handle, offset - tail.length);
    if (closed) return false;
    // 仅追加换行等少量字节时，顺序句柄可比对的片段过短，已读完的小文件可以在一块内重读。
    if (!positioned && lastRead < tail.length && offset === previous?.size && offset <= READ_BYTES) return false;
    if (!positioned && !verifier) {
      // 无定位权限时让第二个只读句柄落后一块，避免每次从头扫描整个文件。
      if (offset !== lastRead) return false;
      verifier = await open(path, { read: true });
      if (closed) return false;
    }
    const source = verifier ?? handle;
    const buffer = new Uint8Array(positioned ? tail.length : lastRead);
    let read = 0;
    while (read < buffer.length && !closed) {
      const count = await source.read(buffer.subarray(read));
      if (!count) return false;
      read += count;
    }
    const length = Math.min(buffer.length, tail.length);
    return tail.slice(-length).every((byte, i) => byte === buffer[buffer.length - length + i]);
  }

  async function readLog() {
    const info = await stat(path);
    if (!info.isFile) throw new InvalidSqlLogError("Not a regular file");
    const rotated = previous && (info.ino !== previous.ino || info.dev !== previous.dev || info.birthtime?.getTime() !== previous.birthtime?.getTime());
    const rewritten = previous && info.size === previous.size && info.mtime?.getTime() !== previous.mtime?.getTime();
    if (file && previous) {
      const restart = rotated || rewritten || info.size < previous.size;
      if (restart || (info.size > offset && tail.length > 0 && !(await matchesTail(file)))) await release();
    }
    previous = info;
    if (!closed && !file) {
      file = await open(path, { read: true });
      if (closed) await release();
      const start = info.size - TAIL_BYTES;
      offset = file && start > 0 && (await seek(file, start)) ? start : 0;
      text = "";
      trimmed = offset > 0;
      leadingBytes = trimmed ? 3 : 0;
      tail = [];
      decoder = new TextDecoder("utf-8", { fatal: true });
    }
    if (file && !closed && info.size > offset) {
      const buffer = new Uint8Array(Math.min(READ_BYTES, info.size - offset));
      const count = await file.read(buffer);
      if (count) {
        let first = 0;
        // 从文件中间开始时跳过被切开的首个字符的续字节。
        while (first < count && first < leadingBytes && (buffer[first] & 0xc0) === 0x80) first++;
        leadingBytes = first === count ? leadingBytes - first : 0;
        lastRead = count;
        tail = [...tail, ...buffer.subarray(0, count).subarray(-CHECK_BYTES)].slice(-CHECK_BYTES);
        offset += count;
        // 一次追加可能只写了半个汉字，后续字节到达时继续解码。
        try {
          text += decoder.decode(buffer.subarray(first, count), { stream: true });
        } catch (e) {
          throw new InvalidSqlLogError(e instanceof Error ? e.message : String(e));
        }
        if (text.length > MAX_LOG_CHARS) {
          const start = text.length - MAX_LOG_CHARS;
          const newline = text.indexOf("\n", start - 1);
          const boundary = newline >= 0 && newline < text.length - 1 ? newline + 1 : start;
          text = text.slice(boundary + (/^[\uDC00-\uDFFF]$/.test(text[boundary]) ? 1 : 0));
          trimmed = true;
        }
      } else {
        // 路径有新增内容而旧句柄已到末尾，下次轮询需重新打开当前文件。
        await release();
      }
      return { text, trimmed, more: !!count && offset < info.size };
    }
    return { text, trimmed, more: false };
  }

  async function poll() {
    if (closed) return { text, trimmed, more: false };
    try {
      return await readLog();
    } catch (e) {
      await release();
      throw e;
    }
  }

  return { poll, close };
}
