import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { getPlatform, type Platform } from "@/lib/backend/platform";

interface ClipboardApi {
  readText?: () => Promise<string> | string;
  writeText?: (text: string) => Promise<void> | void;
  write?: (items: readonly unknown[]) => Promise<void> | void;
}

interface ClipboardNavigator {
  clipboard?: ClipboardApi;
}

interface ClipboardTextarea {
  value: string;
  style: {
    position?: string;
    top?: string;
    left?: string;
    opacity?: string;
  };
  setAttribute(name: string, value: string): void;
  focus?(): void;
  select(): void;
  setSelectionRange?(start: number, end: number): void;
}

interface ClipboardContainer {
  appendChild(node: unknown): unknown;
  removeChild(node: unknown): unknown;
}

interface ClipboardFocusTarget {
  closest?(selector: string): ClipboardContainer | null;
  focus?(options?: FocusOptions): void;
  readonly isConnected?: boolean;
  readonly selectionStart?: number | null;
  readonly selectionEnd?: number | null;
  readonly selectionDirection?: "forward" | "backward" | "none" | null;
  setSelectionRange?(start: number, end: number, direction?: "forward" | "backward" | "none"): void;
}

interface ClipboardDocument {
  body?: ClipboardContainer;
  activeElement?: ClipboardFocusTarget;
  createElement(tagName: "textarea"): ClipboardTextarea;
  getSelection?(): Selection | null;
  execCommand?(command: string): boolean;
}

/** Structural stand-ins for the DOM constructors used by the rich-text path. */
type ClipboardItemConstructor = new (items: Record<string, unknown>) => unknown;
type ClipboardBlobConstructor = new (parts: readonly string[], options?: { type?: string }) => unknown;

export interface ClipboardEnvironment {
  navigator?: ClipboardNavigator;
  document?: ClipboardDocument;
  /** Injected for tests; resolves from `globalThis` in the app. */
  ClipboardItem?: ClipboardItemConstructor;
  /** Injected for tests; resolves from `globalThis` in the app. */
  Blob?: ClipboardBlobConstructor;
}

/**
 * Rewrites the line endings of text destined for the system clipboard.
 *
 * Windows native edit controls (the Win32 EDIT control, and applications built
 * on it such as PowerBuilder) only treat CRLF as a line break, so text copied
 * with bare LF arrives as a single line. Other platforms keep LF.
 *
 * Existing CRLF pairs are matched before bare CR and LF so that already
 * normalized text is left byte-identical.
 */
export function clipboardLineEndings(text: string, platform: Platform = getPlatform()): string {
  if (platform !== "windows") return text;
  return text.replace(/\r\n|\r|\n/g, "\r\n");
}

export interface ClipboardShortcutEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: EventTarget | null;
}

interface SelectionLike {
  anchorNode: Node | null;
  focusNode: Node | null;
  isCollapsed: boolean;
}

interface NativeClipboardSelectionEnvironment {
  getSelection?: () => SelectionLike | null;
}

const EDITABLE_CLIPBOARD_TARGET_SELECTOR = "input, textarea, [contenteditable='true'], [role='textbox']";
const NATIVE_CLIPBOARD_REGION_SELECTOR = "[data-native-clipboard]";
const APP_SELECT_ALL_TARGET_SELECTOR = "[data-grid-root], [data-object-browser-select-all], [data-sql-library-select-all]";
let clipboardWriteRevision = 0;

export function getClipboardWriteRevision(): number {
  return clipboardWriteRevision;
}

function recordClipboardWrite(): void {
  clipboardWriteRevision += 1;
}

function legacyClipboardContainer(document: ClipboardDocument): ClipboardContainer | undefined {
  return document.activeElement?.closest?.("[role='dialog']") ?? document.body;
}

function preserveLegacyClipboardFocus(document: ClipboardDocument): () => void {
  const activeElement = document.activeElement;
  const inputSelection = typeof activeElement?.selectionStart === "number" && typeof activeElement.selectionEnd === "number" ? { start: activeElement.selectionStart, end: activeElement.selectionEnd, direction: activeElement.selectionDirection ?? undefined } : undefined;
  const selection = document.getSelection?.();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  const anchorNode = selection?.anchorNode;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const focusNode = selection?.focusNode;
  const focusOffset = selection?.focusOffset ?? 0;

  return () => {
    try {
      if (selection) {
        selection.removeAllRanges();
        if (ranges.length === 1 && anchorNode?.isConnected && focusNode?.isConnected && selection.setBaseAndExtent) {
          selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
        } else {
          for (const range of ranges) {
            if (range.commonAncestorContainer.isConnected) selection.addRange(range);
          }
        }
      }
    } catch {
      // A removed editor must not turn a successful clipboard write into an error.
    }
    try {
      // Restoring a contenteditable selection may itself move browser focus.
      if (activeElement?.isConnected !== false) {
        activeElement?.focus?.({ preventScroll: true });
        if (inputSelection) activeElement?.setSelectionRange?.(inputSelection.start, inputSelection.end, inputSelection.direction);
      }
    } catch {
      // Focus handlers may have replaced the original input during copying.
    }
  };
}

function closestElement(target: unknown, selector: string): unknown {
  return (target as { closest?: (selector: string) => unknown } | null)?.closest?.(selector) ?? null;
}

export function eventTargetUsesNativeClipboard(event: Pick<ClipboardShortcutEvent, "target">): boolean {
  return !!closestElement(event.target, EDITABLE_CLIPBOARD_TARGET_SELECTOR);
}

function selectionNodeElement(node: Node | null): Element | null {
  if (!node) return null;
  if (typeof Element !== "undefined" && node instanceof Element) return node;
  return (node as { parentElement?: Element | null }).parentElement ?? null;
}

export function isPlainClipboardShortcut(event: ClipboardShortcutEvent, key: string): boolean {
  return !!(event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === key;
}

export function shouldBlockAppNativeSelectAll(event: ClipboardShortcutEvent): boolean {
  return isPlainClipboardShortcut(event, "a") && !eventTargetUsesNativeClipboard(event) && !closestElement(event.target, APP_SELECT_ALL_TARGET_SELECTOR);
}

export function hasNativeClipboardSelection(env: NativeClipboardSelectionEnvironment = globalThis as unknown as NativeClipboardSelectionEnvironment): boolean {
  const selection = env.getSelection?.();
  if (!selection || selection.isCollapsed) return false;
  const anchorRegion = selectionNodeElement(selection.anchorNode)?.closest(NATIVE_CLIPBOARD_REGION_SELECTOR);
  const focusRegion = selectionNodeElement(selection.focusNode)?.closest(NATIVE_CLIPBOARD_REGION_SELECTOR);
  return !!anchorRegion && anchorRegion === focusRegion;
}

export function eventTargetAllowsNativeClipboard(event: ClipboardShortcutEvent, env: NativeClipboardSelectionEnvironment = globalThis as unknown as NativeClipboardSelectionEnvironment): boolean {
  if (eventTargetUsesNativeClipboard(event)) return true;
  return isPlainClipboardShortcut(event, "c") && hasNativeClipboardSelection(env);
}

export function eventTargetAllowsAppClipboardShortcut(event: ClipboardShortcutEvent, key = "v"): boolean {
  if (!isPlainClipboardShortcut(event, key)) return false;
  return !eventTargetUsesNativeClipboard(event);
}

export async function readTextFromClipboard(env: ClipboardEnvironment = globalThis as unknown as ClipboardEnvironment): Promise<string> {
  if (isTauriRuntime(env as unknown as Record<string, unknown>)) {
    try {
      const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
      return await readText();
    } catch {
      // Fall through to Web Clipboard when the native plugin is unavailable.
    }
  }

  if (env.navigator?.clipboard?.readText) {
    return await env.navigator.clipboard.readText();
  }

  throw new Error("Clipboard API is not available");
}

/**
 * Whether this runtime can read the clipboard on demand.
 *
 * The Web Clipboard API is only exposed in secure contexts (HTTPS or
 * localhost). A DBX web build served over plain HTTP — for example a Docker
 * deployment opened by LAN IP — has no `navigator.clipboard`, so callers that
 * need clipboard text must fall back to a user-initiated paste event instead of
 * failing outright (issue #15158).
 */
export function canReadClipboardText(env: ClipboardEnvironment = globalThis as unknown as ClipboardEnvironment): boolean {
  if (isTauriRuntime(env as unknown as Record<string, unknown>)) return true;
  return typeof env.navigator?.clipboard?.readText === "function";
}

export interface ClipboardImagePayload {
  contentType: "image/png";
  dataBase64: string;
  width: number;
  height: number;
}

export async function readImageFromClipboard(): Promise<ClipboardImagePayload> {
  if (!isTauriRuntime()) throw new Error("Clipboard image reads require the desktop host");
  const { readImage } = await import("@tauri-apps/plugin-clipboard-manager");
  const image = await readImage();
  try {
    const [{ width, height }, rgba] = await Promise.all([image.size(), image.rgba()]);
    if (!width || !height || rgba.byteLength !== width * height * 4) throw new Error("Clipboard does not contain a valid image");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Clipboard image conversion is unavailable");
    const pixels = new Uint8ClampedArray(rgba.byteLength);
    pixels.set(rgba);
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("Clipboard image conversion failed"))), "image/png");
    });
    return { contentType: "image/png", dataBase64: bytesToBase64(new Uint8Array(await blob.arrayBuffer())), width, height };
  } finally {
    await image.close();
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

let x11ClipboardTextLimit: Promise<number | null> | undefined;

async function tryWriteX11Clipboard(text: string, html?: string): Promise<boolean> {
  x11ClipboardTextLimit ??= import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke<number | null>("get_x11_clipboard_text_limit"))
    .catch(() => {
      x11ClipboardTextLimit = undefined;
      return null;
    });
  const limit = await x11ClipboardTextLimit;
  if (limit === null) return false;

  // Keep the X11 limit even when GTK is unavailable and we fall back to arboard.
  // Each UTF-16 code unit contributes at most three UTF-8 bytes.
  const flavors = html === undefined ? [text] : [text, html];
  const encoder = new TextEncoder();
  if (flavors.some((flavor) => flavor.length * 3 > limit && encoder.encode(flavor).byteLength > limit)) {
    const { default: i18n } = await import("@/i18n");
    throw new Error(i18n.global.t("common.x11ClipboardTextTooLarge"));
  }

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<boolean>("write_x11_clipboard", { text, html });
  } catch {
    // Older desktop hosts only expose the clipboard plugin.
    return false;
  }
}

export async function copyToClipboard(text: string, env: ClipboardEnvironment = globalThis as unknown as ClipboardEnvironment): Promise<void> {
  const platform = getPlatform();
  text = clipboardLineEndings(text, platform);

  if (isTauriRuntime(env as unknown as Record<string, unknown>)) {
    if (platform === "linux" && (await tryWriteX11Clipboard(text))) {
      recordClipboardWrite();
      return;
    }
    try {
      const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
      await writeText(text);
      recordClipboardWrite();
      return;
    } catch {
      // Preserve Web Clipboard and legacy copy compatibility when native writes fail.
    }
  }

  try {
    if (env.navigator?.clipboard?.writeText) {
      await env.navigator.clipboard.writeText(text);
      recordClipboardWrite();
      return;
    }
  } catch {
    // Fall through to the legacy copy path for non-secure web contexts.
  }

  const document = env.document;
  const container = document ? legacyClipboardContainer(document) : undefined;
  if (!document || !container || !document.execCommand) {
    throw new Error("Clipboard API is not available");
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";

  // Capture only when the synchronous fallback starts: a pending Web Clipboard
  // request may have allowed the user to move focus to another editor.
  const restoreFocus = preserveLegacyClipboardFocus(document);
  container.appendChild(textarea);
  try {
    textarea.focus?.();
    textarea.select();
    textarea.setSelectionRange?.(0, text.length);
    if (!document.execCommand("copy")) {
      throw new Error("Clipboard copy failed");
    }
    recordClipboardWrite();
  } finally {
    try {
      container.removeChild(textarea);
    } finally {
      restoreFocus();
    }
  }
}

/**
 * Write both an HTML flavor and a plain-text flavor to the system clipboard.
 *
 * Rich-text targets (email clients, Word, chat apps) pick up `text/html` and
 * keep the formatting, while plain-text targets fall back to `text` — so the
 * same copy works everywhere.
 *
 * Order of attempts:
 * 1. GTK for the Linux X11 path, then Tauri `clipboard-manager` `writeHtml`
 *    with the plain-text flavor in `altText`.
 * 2. Web `navigator.clipboard.write` with a two-flavor `ClipboardItem`.
 * 3. Plain text via {@link copyToClipboard}. Rich writes need a secure
 *    context, and a non-secure web deployment should still copy something
 *    rather than fail.
 */
export async function copyRichTextToClipboard(html: string, text: string, env: ClipboardEnvironment = globalThis as unknown as ClipboardEnvironment): Promise<void> {
  const platform = getPlatform();
  text = clipboardLineEndings(text, platform);
  if (isTauriRuntime(env as unknown as Record<string, unknown>)) {
    if (platform === "linux" && (await tryWriteX11Clipboard(text, html))) {
      recordClipboardWrite();
      return;
    }
    try {
      const { writeHtml } = await import("@tauri-apps/plugin-clipboard-manager");
      await writeHtml(html, text);
      recordClipboardWrite();
      return;
    } catch {
      // Fall through to the Web Clipboard rich-text path.
    }
  }

  try {
    const ClipboardItem = env.ClipboardItem;
    const Blob = env.Blob;
    if (env.navigator?.clipboard?.write && typeof ClipboardItem === "function" && typeof Blob === "function") {
      await env.navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([text], { type: "text/plain" }),
        }),
      ]);
      recordClipboardWrite();
      return;
    }
  } catch {
    // Fall through to the plain-text path so the copy still succeeds.
  }

  await copyToClipboard(text, env);
}
