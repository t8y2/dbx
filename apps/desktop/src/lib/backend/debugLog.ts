import { watch } from "vue";
import { recordStallSample, stallRecording } from "./uiStallReport";
import { installUiStallMonitor, supportsLongTaskEntries, UI_STALL_CHECK_INTERVAL_MS, UI_STALL_THRESHOLD_MS } from "./uiStallMonitor";

const DEBUG_LOG_ENABLED_KEY = "dbx-debug-logging-enabled";
const DEBUG_LOG_ENTRIES_KEY = "dbx-debug-log-entries";
const MAX_DEBUG_LOG_ENTRIES = 1500;
const MAX_TEXT_LENGTH = 4000;
const MAX_LABEL_LENGTH = 120;

type DebugLogLevel = "debug" | "info" | "log" | "warn" | "error";

interface DebugLogEntry {
  timestamp: string;
  level: DebugLogLevel;
  message: string;
}

export interface BrowserMemorySnapshot {
  jsHeapUsedBytes?: number;
  jsHeapTotalBytes?: number;
  jsHeapLimitBytes?: number;
  deviceMemoryGiB?: number;
  hardwareConcurrency?: number;
}

export interface NativeProcessMemorySnapshot {
  residentBytes: number;
  virtualBytes: number;
  totalMemoryBytes: number;
  usedMemoryBytes: number;
}

let installed = false;
let originalConsole: Partial<Record<DebugLogLevel, (...args: unknown[]) => void>> = {};

function safeLocalStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore quota or unavailable storage errors. The app should keep running.
  }
}

function safeLocalStorageRemove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

export function isDebugLoggingEnabled(): boolean {
  return safeLocalStorageGet(DEBUG_LOG_ENABLED_KEY) === "1";
}

// Browser only: the stored value is the whole entry array, so re-reading it costs a JSON
// parse and rewriting it costs a JSON stringify plus a synchronous
// localStorage write. Doing that per console call made every click and menu
// interaction on a large document rewrite a multi-hundred-KB buffer, which is
// itself a long task. Keep the parsed array as the working copy, only re-parse
// when the stored value changed underneath us, and write back in batches.
const DEBUG_LOG_FLUSH_DELAY_MS = 200;
const DEBUG_LOG_FLUSH_HOOK_INSTALLED_KEY = "__dbxDebugLogFlushHook";
let cachedRawEntries: string | null = null;
let cachedEntries: DebugLogEntry[] = [];
let pendingFlushTimer: ReturnType<typeof setTimeout> | null = null;

function parseEntries(raw: string | null): DebugLogEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-MAX_DEBUG_LOG_ENTRIES) : [];
  } catch {
    return [];
  }
}

function readEntries(): DebugLogEntry[] {
  const raw = safeLocalStorageGet(DEBUG_LOG_ENTRIES_KEY);
  if (raw !== cachedRawEntries) {
    cachedRawEntries = raw;
    cachedEntries = parseEntries(raw);
  }
  return cachedEntries;
}

// Keep append, export and clear ordered even when the native filesystem is slow.
// Limit pending UTF-16 units so even a fully multibyte batch fits the 2 MiB IPC batch limit.
const MAX_PENDING_UNITS = 512 * 1024;
let pendingLines = "";
let queuedUnits = 0;
let desktopQueue = Promise.resolve();
let droppedLogs = false;

function desktopTask<T>(task: () => Promise<T>): Promise<T> {
  const result = desktopQueue.then(task);
  desktopQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function formatEntry(entry: DebugLogEntry) {
  return `[${entry.timestamp}] [${entry.level.toUpperCase()}] ${entry.message}`;
}

function flushDesktopEntries() {
  if (!pendingLines) return;
  const batch = pendingLines;
  pendingLines = "";
  queuedUnits += batch.length;
  void desktopTask(async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("append_frontend_debug_logs", { batch });
    } catch {
      // Never feed logging failures back into the captured console or WebKit.
      droppedLogs = true;
    } finally {
      queuedUnits -= batch.length;
    }
  });
}

function flushEntries() {
  if (pendingFlushTimer !== null) {
    clearTimeout(pendingFlushTimer);
    pendingFlushTimer = null;
  }
  if (isTauriRuntimeLike()) return flushDesktopEntries();
  const serialized = JSON.stringify(cachedEntries.slice(-MAX_DEBUG_LOG_ENTRIES));
  cachedRawEntries = serialized;
  safeLocalStorageSet(DEBUG_LOG_ENTRIES_KEY, serialized);
}

function scheduleEntriesFlush(immediate: boolean) {
  if (immediate) {
    flushEntries();
    return;
  }
  if (pendingFlushTimer !== null) return;
  pendingFlushTimer = setTimeout(() => {
    pendingFlushTimer = null;
    flushEntries();
  }, DEBUG_LOG_FLUSH_DELAY_MS);
}

// A pending batch would be lost when the WebView is torn down or hidden.
function installEntriesFlushHooks() {
  const host = globalThis as Record<string, unknown>;
  if (host[DEBUG_LOG_FLUSH_HOOK_INSTALLED_KEY]) return;
  host[DEBUG_LOG_FLUSH_HOOK_INSTALLED_KEY] = true;
  if (typeof window !== "undefined") window.addEventListener("pagehide", () => flushEntries());
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushEntries();
    });
  }
}

function redactSensitiveText(value: string): string {
  return value.replace(/("[^"]*(?:password|passphrase|api[_-]?key|token|secret|jwt|connection[_-]?string)[^"]*"\s*:\s*")([^"]*)(")/gi, "$1[redacted]$3").replace(/\b([^=&\s]*(?:password|passphrase|api[_-]?key|token|secret|jwt)[^=&\s]*)=([^&\s]+)/gi, "$1=[redacted]");
}

function formatValue(value: unknown, seen = new WeakSet<object>()): string {
  if (value instanceof Error) {
    return redactSensitiveText([value.name, value.message, value.stack].filter(Boolean).join(": "));
  }
  if (typeof value === "string") return redactSensitiveText(value);
  if (typeof value !== "object" || value === null) return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    return redactSensitiveText(
      JSON.stringify(value, (_key, item) => {
        if (typeof item === "function") return `[Function ${item.name || "anonymous"}]`;
        return item;
      }),
    );
  } catch {
    return redactSensitiveText(String(value));
  }
}

function formatArgs(args: unknown[]): string {
  const message = args.map((arg) => formatValue(arg)).join(" ");
  return message.length > MAX_TEXT_LENGTH ? `${message.slice(0, MAX_TEXT_LENGTH)}...` : message;
}

// Pads date/time parts to keep timestamps width-stable.
export function padNumber(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

// Formats the local UTC offset in RFC 3339 style.
export function formatLocalTimezoneOffset(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteMinutes = Math.abs(offsetMinutes);
  return `${sign}${padNumber(Math.floor(absoluteMinutes / 60))}:${padNumber(absoluteMinutes % 60)}`;
}

// Formats a local timestamp with milliseconds and timezone.
export function formatLocalTimestamp(date = new Date()): string {
  return `${date.getFullYear()}-${padNumber(date.getMonth() + 1)}-${padNumber(date.getDate())}T${padNumber(date.getHours())}:${padNumber(date.getMinutes())}:${padNumber(date.getSeconds())}.${padNumber(date.getMilliseconds(), 3)}${formatLocalTimezoneOffset(date)}`;
}

// Converts the local timestamp into a Windows-safe filename token.
export function formatLocalTimestampForFilename(date = new Date()): string {
  return formatLocalTimestamp(date).replace(/[:.]/g, "-");
}

export function appendDebugLog(level: DebugLogLevel, ...args: unknown[]) {
  if (!isDebugLoggingEnabled()) return;
  const entry = {
    timestamp: formatLocalTimestamp(),
    level,
    message: formatArgs(args),
  };
  if (isTauriRuntimeLike()) {
    const line = formatEntry(entry) + "\n";
    if (queuedUnits + pendingLines.length + line.length > MAX_PENDING_UNITS) {
      droppedLogs = true;
      return;
    }
    pendingLines += line;
    scheduleEntriesFlush(level === "error");
    return;
  }
  const entries = readEntries();
  entries.push(entry);
  if (entries.length > MAX_DEBUG_LOG_ENTRIES) entries.splice(0, entries.length - MAX_DEBUG_LOG_ENTRIES);
  // Errors are the entries most likely to be needed after a crash.
  scheduleEntriesFlush(level === "error");
}

export function getBrowserMemorySnapshot(): BrowserMemorySnapshot {
  const snapshot: BrowserMemorySnapshot = {};
  const memory = (typeof performance !== "undefined" ? performance : undefined) as
    | (Performance & {
        memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number };
      })
    | undefined;
  if (memory?.memory?.usedJSHeapSize !== undefined) snapshot.jsHeapUsedBytes = memory.memory.usedJSHeapSize;
  if (memory?.memory?.totalJSHeapSize !== undefined) snapshot.jsHeapTotalBytes = memory.memory.totalJSHeapSize;
  if (memory?.memory?.jsHeapSizeLimit !== undefined) snapshot.jsHeapLimitBytes = memory.memory.jsHeapSizeLimit;
  if (typeof navigator !== "undefined") {
    const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (deviceMemory !== undefined) snapshot.deviceMemoryGiB = deviceMemory;
    if (navigator.hardwareConcurrency) snapshot.hardwareConcurrency = navigator.hardwareConcurrency;
  }
  return snapshot;
}

export async function appendNativeProcessMemoryLog(event: string, context: Record<string, unknown> = {}) {
  if (!isDebugLoggingEnabled() || !isTauriRuntimeLike()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const memory = await invoke<NativeProcessMemorySnapshot>("get_process_memory_info");
    appendDebugLog("info", `[DBX][native-memory:${event}]`, { ...context, ...memory });
  } catch (error) {
    appendDebugLog("warn", `[DBX][native-memory:${event}:error]`, { ...context, error });
  }
}

export function setDebugLoggingEnabled(enabled: boolean) {
  safeLocalStorageSet(DEBUG_LOG_ENABLED_KEY, enabled ? "1" : "0");
  if (enabled) {
    appendDebugLog("info", "[DBX][debug-log] enabled", {
      url: location.href,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      devicePixelRatio: window.devicePixelRatio,
      language: navigator.language,
      online: navigator.onLine,
    });
  }
}

export function clearDebugLogs() {
  if (pendingFlushTimer !== null) {
    clearTimeout(pendingFlushTimer);
    pendingFlushTimer = null;
  }
  cachedRawEntries = null;
  cachedEntries = [];
  safeLocalStorageRemove(DEBUG_LOG_ENTRIES_KEY);
  pendingLines = "";
  if (isTauriRuntimeLike()) {
    return desktopTask(async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("clear_frontend_debug_logs");
      droppedLogs = false;
    });
  }
}

export function getDebugLogText(): string {
  const entries = readEntries();
  const header = [`DBX debug log`, `Exported: ${formatLocalTimestamp()}`, `User agent: ${navigator.userAgent}`, `Platform: ${navigator.platform}`, `Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown"}`, ""];
  const body = entries.map(formatEntry);
  return [...header, ...body].join("\n");
}

export async function downloadDebugLogs() {
  if (isTauriRuntimeLike()) {
    flushEntries();
    await desktopQueue;
    const { invoke } = await import("@tauri-apps/api/core");
    const footer = await debugLogFooter();
    return invoke<boolean>("export_frontend_debug_logs", { header: getDebugLogText(), footer });
  }
  const filename = `dbx-debug-log-${formatLocalTimestampForFilename()}.txt`;
  const text = await getDebugLogBundleText();
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
  return true;
}

export async function getDebugLogBundleText(): Promise<string> {
  const sections = [getDebugLogText()];
  if (isTauriRuntimeLike()) {
    flushEntries();
    const logs = await desktopTask(async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<string>("read_frontend_debug_logs");
    }).catch((error) => `Failed to load frontend logs: ${formatValue(error)}`);
    if (logs) sections.push(logs);
  }
  return sections.join("\n") + (await debugLogFooter());
}

async function debugLogFooter() {
  const sections = [""];
  if (droppedLogs) sections.push("Some frontend debug logs could not be persisted.");
  const nativeLogs = await loadNativeDebugLogs().catch((error) => `Failed to load native logs: ${formatValue(error)}`);
  if (nativeLogs) {
    sections.push(["", "===== Native / Tauri logs =====", nativeLogs].join("\n"));
  }
  return sections.join("\n");
}

async function loadNativeDebugLogs(): Promise<string> {
  if (!isTauriRuntimeLike()) return "";
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("load_native_debug_logs");
}

function isTauriRuntimeLike(): boolean {
  return "__TAURI_INTERNALS__" in globalThis || "__TAURI__" in globalThis;
}

export function installDebugLogCapture() {
  if (installed) return;
  installed = true;
  installEntriesFlushHooks();
  originalConsole = {
    debug: console.debug.bind(console),
    info: console.info.bind(console),
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  (Object.keys(originalConsole) as DebugLogLevel[]).forEach((level) => {
    console[level] = (...args: unknown[]) => {
      appendDebugLog(level, ...args);
      originalConsole[level]?.(...args);
    };
  });
  window.addEventListener("error", (event) => {
    const target = event.target;
    if (target instanceof HTMLElement) {
      appendDebugLog("error", "[window:resource-error]", describeElement(target));
      return;
    }
    appendDebugLog("error", "[window:error]", event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    appendDebugLog("error", "[window:unhandledrejection]", event.reason);
  });
  window.addEventListener("online", () => appendDebugLog("info", "[window:online]"));
  window.addEventListener("offline", () => appendDebugLog("warn", "[window:offline]"));
  window.addEventListener("hashchange", () => appendDebugLog("info", "[window:hashchange]", location.hash));
  document.addEventListener("visibilitychange", () => {
    appendDebugLog("info", "[document:visibilitychange]", document.visibilityState);
  });
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof HTMLElement ? interactiveElement(event.target) : null;
      if (!target) return;
      appendDebugLog("debug", "[ui:click]", describeElement(target));
    },
    true,
  );
  document.addEventListener(
    "change",
    (event) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!target || !isFormControl(target)) return;
      appendDebugLog("debug", "[ui:change]", describeElement(target));
    },
    true,
  );
  installPerformanceCapture();
}

function installPerformanceCapture() {
  // WebKit (WKWebView, WebKitGTK) accepts a `longtask` observer but never fires
  // it, so a stall there would go unrecorded; measure timer drift instead.
  if (!supportsLongTaskEntries()) {
    // 录制开关变化时立即替换空闲检测器，避免首次卡顿落在两秒轮询间隙。
    watch(
      stallRecording,
      (_, __, onCleanup) => {
        onCleanup(
          installUiStallMonitor({
            isEnabled: () => stallRecording.value || isDebugLoggingEnabled(),
            onStall: (report) => {
              recordStallSample({ source: report.source, durationMs: report.lagMs, startTime: performance.now() - report.lagMs - UI_STALL_CHECK_INTERVAL_MS });
              appendDebugLog("warn", "[performance:ui-stall]", report);
            },
          }),
        );
      },
      { immediate: true, flush: "sync" },
    );
    return;
  }
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration >= UI_STALL_THRESHOLD_MS) {
          recordStallSample({ source: "long-task", durationMs: entry.duration, startTime: entry.startTime });
          appendDebugLog("warn", "[performance:long-task]", {
            name: entry.name,
            durationMs: Math.round(entry.duration),
            startTimeMs: Math.round(entry.startTime),
          });
        }
      }
    });
    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    // The entry type was advertised but the observer could not be created.
  }
}

function interactiveElement(target: HTMLElement): HTMLElement | null {
  return target.closest(["button", "a[href]", "input", "select", "textarea", "[role='button']", "[role='menuitem']", "[role='tab']", "[data-debug-id]"].join(","));
}

function isFormControl(target: HTMLElement): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement || target.getAttribute("role") === "switch";
}

function describeElement(element: HTMLElement): Record<string, string> {
  const label = element.getAttribute("data-debug-id") || element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent || "";
  const attrs: Record<string, string> = {
    tag: element.tagName.toLowerCase(),
  };
  if (element.id) attrs.id = element.id;
  const role = element.getAttribute("role");
  if (role) attrs.role = role;
  const type = element.getAttribute("type");
  if (type) attrs.type = type;
  const safeLabel = redactSensitiveText(label.trim().replace(/\s+/g, " "));
  if (safeLabel) attrs.label = safeLabel.slice(0, MAX_LABEL_LENGTH);
  const testId = element.getAttribute("data-testid");
  if (testId) attrs.testId = testId;
  return attrs;
}
