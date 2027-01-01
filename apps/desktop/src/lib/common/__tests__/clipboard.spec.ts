import { afterEach, describe, expect, it, vi } from "vitest";

import { clipboardLineEndings, copyRichTextToClipboard, copyToClipboard, type ClipboardEnvironment } from "@/lib/common/clipboard";

const {
  invoke,
  writeText: nativeWriteText,
  writeHtml: nativeWriteHtml,
} = vi.hoisted(() => ({
  invoke: vi.fn(),
  writeText: vi.fn(),
  writeHtml: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: nativeWriteText, writeHtml: nativeWriteHtml }));

afterEach(() => {
  vi.restoreAllMocks();
});

function legacyClipboardEnvironment(activeDialog?: { appendChild: ReturnType<typeof vi.fn>; removeChild: ReturnType<typeof vi.fn> }) {
  const textarea = {
    value: "",
    style: {},
    setAttribute: vi.fn(),
    focus: vi.fn(),
    select: vi.fn(),
    setSelectionRange: vi.fn(),
  };
  const body = { appendChild: vi.fn(), removeChild: vi.fn() };
  const env: ClipboardEnvironment = {
    navigator: { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } },
    document: {
      body,
      activeElement: activeDialog ? { closest: vi.fn().mockReturnValue(activeDialog) } : undefined,
      createElement: vi.fn().mockReturnValue(textarea),
      execCommand: vi.fn().mockReturnValue(true),
    },
  };
  return { body, env, textarea };
}

describe("Linux desktop clipboard", () => {
  function linuxDesktopEnvironment() {
    vi.resetModules();
    invoke.mockReset();
    nativeWriteText.mockReset();
    nativeWriteHtml.mockReset();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
    const { env } = legacyClipboardEnvironment();
    return { ...env, __TAURI_INTERNALS__: {} };
  }

  it("uses the GTK text targets on X11 and rejects oversized UTF-8 text before any write", async () => {
    const env = linuxDesktopEnvironment();
    const { copyToClipboard, getClipboardWriteRevision } = await import("@/lib/common/clipboard");
    invoke.mockResolvedValueOnce(6).mockResolvedValueOnce(true);

    await copyToClipboard("数据", env);
    await expect(copyToClipboard("数据1", env)).rejects.toThrow(/export.*file/i);

    expect(invoke.mock.calls).toEqual([["get_x11_clipboard_text_limit"], ["write_x11_clipboard", { text: "数据" }]]);
    expect(getClipboardWriteRevision()).toBe(1);
    expect(nativeWriteText).not.toHaveBeenCalled();
    expect(env.navigator?.clipboard?.writeText).not.toHaveBeenCalled();
    expect(env.document?.execCommand).not.toHaveBeenCalled();
  });

  it("sends HTML with its plain-text alternative and checks the HTML size separately", async () => {
    const env = linuxDesktopEnvironment();
    const { copyRichTextToClipboard, getClipboardWriteRevision } = await import("@/lib/common/clipboard");
    invoke.mockResolvedValueOnce(8).mockResolvedValueOnce(true);

    await copyRichTextToClipboard("<b>x</b>", "x", env);
    await expect(copyRichTextToClipboard("<b>xy</b>", "xy", env)).rejects.toThrow(/export.*file/i);

    expect(invoke.mock.calls).toEqual([["get_x11_clipboard_text_limit"], ["write_x11_clipboard", { text: "x", html: "<b>x</b>" }]]);
    expect(getClipboardWriteRevision()).toBe(1);
    expect(nativeWriteHtml).not.toHaveBeenCalled();
    expect(env.navigator?.clipboard?.writeText).not.toHaveBeenCalled();
    expect(env.document?.execCommand).not.toHaveBeenCalled();
  });

  it("falls back to the clipboard plugin when GTK cannot claim the clipboard or the command is missing", async () => {
    const env = linuxDesktopEnvironment();
    const { copyToClipboard, copyRichTextToClipboard, getClipboardWriteRevision } = await import("@/lib/common/clipboard");
    invoke.mockResolvedValueOnce(128).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("unknown command"));

    await copyToClipboard("plain", env);
    await copyRichTextToClipboard("<b>rich</b>", "rich", env);

    expect(nativeWriteText).toHaveBeenCalledExactlyOnceWith("plain");
    expect(nativeWriteHtml).toHaveBeenCalledExactlyOnceWith("<b>rich</b>", "rich");
    expect(getClipboardWriteRevision()).toBe(2);
    expect(env.navigator?.clipboard?.writeText).not.toHaveBeenCalled();
    expect(env.document?.execCommand).not.toHaveBeenCalled();
  });

  it("lets a native Wayland copy exceed the X11 request limit", async () => {
    const env = linuxDesktopEnvironment();
    const { copyToClipboard } = await import("@/lib/common/clipboard");
    invoke.mockResolvedValue(null);
    const text = "x".repeat(16 * 1024 * 1024 + 1);

    await copyToClipboard(text, env);

    expect(invoke).toHaveBeenCalledExactlyOnceWith("get_x11_clipboard_text_limit");
    expect(nativeWriteText).toHaveBeenCalledExactlyOnceWith(text);
  });
});

describe("copyToClipboard", () => {
  it("keeps the legacy copy target inside the active dialog", async () => {
    const dialog = { appendChild: vi.fn(), removeChild: vi.fn() };
    const { body, env, textarea } = legacyClipboardEnvironment(dialog);

    await copyToClipboard("connection failed", env);

    expect(dialog.appendChild).toHaveBeenCalledWith(textarea);
    expect(dialog.removeChild).toHaveBeenCalledWith(textarea);
    expect(body.appendChild).not.toHaveBeenCalled();
    expect(textarea.value).toBe("connection failed");
  });

  it("uses the document body when no dialog is active", async () => {
    const { body, env, textarea } = legacyClipboardEnvironment();

    await copyToClipboard("copied text", env);

    expect(body.appendChild).toHaveBeenCalledWith(textarea);
    expect(body.removeChild).toHaveBeenCalledWith(textarea);
  });

  it("writes CRLF line endings on Windows", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const writeText = vi.fn();

    await copyToClipboard("SELECT 1\nFROM t\nWHERE x = 1", { navigator: { clipboard: { writeText } } });

    expect(writeText).toHaveBeenCalledWith("SELECT 1\r\nFROM t\r\nWHERE x = 1");
  });

  it("keeps LF line endings off Windows", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const writeText = vi.fn();

    await copyToClipboard("SELECT 1\nFROM t", { navigator: { clipboard: { writeText } } });

    expect(writeText).toHaveBeenCalledWith("SELECT 1\nFROM t");
  });
});

describe("clipboardLineEndings", () => {
  it("converts bare LF and CR to CRLF on Windows", () => {
    expect(clipboardLineEndings("a\nb\rc", "windows")).toBe("a\r\nb\r\nc");
  });

  it("leaves text that already uses CRLF untouched", () => {
    expect(clipboardLineEndings("a\r\nb\r\n", "windows")).toBe("a\r\nb\r\n");
  });

  it("leaves single-line text untouched on Windows", () => {
    expect(clipboardLineEndings("SELECT 1", "windows")).toBe("SELECT 1");
  });

  it("returns the text unchanged on other platforms", () => {
    expect(clipboardLineEndings("a\nb", "macos")).toBe("a\nb");
    expect(clipboardLineEndings("a\nb", "linux")).toBe("a\nb");
  });
});

class FakeBlob {
  constructor(
    readonly parts: readonly string[],
    readonly options?: { type?: string },
  ) {}
}

class FakeClipboardItem {
  constructor(readonly items: Record<string, unknown>) {}
}

function richClipboardEnvironment(write = vi.fn().mockResolvedValue(undefined)) {
  const env: ClipboardEnvironment = {
    navigator: { clipboard: { write } },
    ClipboardItem: FakeClipboardItem,
    Blob: FakeBlob,
  };
  return { env, write };
}

describe("copyRichTextToClipboard", () => {
  it("writes an html flavor and a plain-text flavor in one item", async () => {
    const { env, write } = richClipboardEnvironment();

    await copyRichTextToClipboard('<pre style="color:#000">SELECT</pre>', "SELECT", env);

    expect(write).toHaveBeenCalledTimes(1);
    const [items] = write.mock.calls[0]!;
    const [item] = items as FakeClipboardItem[];
    const flavors = item!.items;
    expect(flavors["text/html"]).toMatchObject({ parts: ['<pre style="color:#000">SELECT</pre>'], options: { type: "text/html" } });
    expect(flavors["text/plain"]).toMatchObject({ parts: ["SELECT"], options: { type: "text/plain" } });
  });

  it("normalizes the plain-text flavor to CRLF on Windows", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    const { env, write } = richClipboardEnvironment();

    await copyRichTextToClipboard("<pre>SELECT 1\nFROM t</pre>", "SELECT 1\nFROM t", env);

    const [items] = write.mock.calls[0]!;
    const [item] = items as FakeClipboardItem[];
    expect(item!.items["text/html"]).toMatchObject({ parts: ["<pre>SELECT 1\nFROM t</pre>"] });
    expect(item!.items["text/plain"]).toMatchObject({ parts: ["SELECT 1\r\nFROM t"] });
  });

  it("falls back to plain text when the async clipboard rejects the rich write", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const env: ClipboardEnvironment = {
      navigator: { clipboard: { write: vi.fn().mockRejectedValue(new Error("denied")), writeText } },
      ClipboardItem: FakeClipboardItem,
      Blob: FakeBlob,
    };

    await copyRichTextToClipboard("<pre>SELECT</pre>", "SELECT", env);

    expect(writeText).toHaveBeenCalledWith("SELECT");
  });

  it("falls back to the legacy copy path when no rich clipboard api exists", async () => {
    const { env, textarea } = legacyClipboardEnvironment();

    await copyRichTextToClipboard("<pre>SELECT 1;</pre>", "SELECT 1;", env);

    expect(textarea.value).toBe("SELECT 1;");
    expect(env.document?.execCommand).toHaveBeenCalledWith("copy");
  });
});
