import { createApp } from "vue";
import "./styles/globals.css";
import { flushDesktopStorageForClose, installDesktopLocalStorage } from "@/lib/backend/desktopLocalStorage";
import { installDebugLogCapture } from "@/lib/backend/debugLog";
import { retryStartupAfterPreloadFailure } from "@/lib/startup/startupPreloadRecovery";
import { markStartupPhase } from "@/lib/startup/startupTiming";
import { applyLegacyWebViewClass, isBlockingCompatFailure } from "@/lib/ui/legacyWebView";
import { hydrateAppAppearance } from "@/lib/app/appAppearance";
import { isFloatingPluginWindow } from "@/lib/app/windowContext";
import { getPlatform } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { installWebKitClipboardGuard } from "@/lib/common/webkitClipboardGuard";

function startupErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return [error.message, error.stack].filter(Boolean).join("\n");
  }
  return String(error);
}

function renderStartupError(error: unknown, storageFailure = false) {
  if (!storageFailure && retryStartupAfterPreloadFailure(error)) return;
  const message = startupErrorMessage(error);
  console.error("[STARTUP] bootstrap failed", error);
  const root = document.querySelector<HTMLDivElement>("#root");
  if (!root) return;
  root.innerHTML = "";
  const panel = document.createElement("div");
  panel.style.cssText = ["display:flex", "min-height:100vh", "align-items:center", "justify-content:center", "background:#ffffff", "color:#111827", "padding:24px", "font-family:ui-sans-serif,system-ui,sans-serif"].join(";");
  const card = document.createElement("div");
  card.style.cssText = ["max-width:760px", "width:100%", "border:1px solid #e5e7eb", "border-radius: var(--dbx-radius-fixed-6)", "padding:20px", "box-shadow:0 10px 30px rgba(0,0,0,0.08)", "background:#fff"].join(";");
  const title = document.createElement("h1");
  title.textContent = "DBX startup failed";
  title.style.cssText = "margin:0 0 12px;font-size:18px;font-weight:700;";
  const text = document.createElement("p");
  text.textContent = "The desktop UI crashed during startup. Please copy the error below and send it to the DBX team.";
  text.style.cssText = "margin:0 0 12px;font-size:13px;line-height:1.5;color:#4b5563;";
  const pre = document.createElement("pre");
  pre.textContent = message;
  pre.style.cssText = ["margin:0", "white-space:pre-wrap", "word-break:break-word", "font-size:12px", "line-height:1.5", "background:#f9fafb", "border-radius: var(--dbx-radius-fixed-4)", "padding:12px", "overflow:auto"].join(";");
  card.append(title, text, pre);
  if (storageFailure) {
    const zh = navigator.language.startsWith("zh");
    title.textContent = zh ? "无法打开本地存储" : "Unable to open local storage";
    text.textContent = zh ? "DBX 已暂停启动，原有 WebView 数据已保留。请检查磁盘空间、数据目录权限和 WebView 存储访问权限，然后重试。" : "Startup paused. Your original WebView data is preserved. Check free space, data directory permissions and WebView storage access, then retry.";
    const retry = document.createElement("button");
    retry.textContent = zh ? "重试" : "Retry";
    retry.style.cssText = "margin-top:16px;padding:8px 16px;background:#1d4ed8;color:white;border-radius:6px;cursor:pointer";
    retry.onclick = () => {
      retry.disabled = true;
      void bootstrap().catch(renderStartupError);
    };
    card.append(retry);
  }
  panel.append(card);
  root.append(panel);
}

function installStartupErrorHandlers() {
  window.addEventListener("error", (event) => {
    console.error("[STARTUP] window error", event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    console.error("[STARTUP] unhandled rejection", event.reason);
  });
}

function installGlobalInputAttrs() {
  const ATTRS: [string, string][] = [
    ["autocomplete", "off"],
    ["autocapitalize", "off"],
    ["autocorrect", "off"],
    ["spellcheck", "false"],
  ];
  const MARKER = "data-input-attrs-set";
  const apply = (el: Element) => {
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && !el.hasAttribute(MARKER)) {
      for (const [k, v] of ATTRS) el.setAttribute(k, v);
      el.setAttribute(MARKER, "");
    }
  };
  document.querySelectorAll("input, textarea").forEach(apply);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node instanceof Element) {
          apply(node);
          node.querySelectorAll("input, textarea").forEach(apply);
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}

async function bootstrap() {
  markStartupPhase("bootstrap");
  console.log("[STARTUP] frontend bootstrap begin");

  // The inline engine probe in index.html has already painted an upgrade notice when this
  // engine cannot style the shell; mounting over it would only replace a readable message
  // with an unstyled UI. The notice's own button reloads once the user opts to continue.
  if (isBlockingCompatFailure()) {
    markStartupPhase("compat-blocked");
    console.warn("[STARTUP] blocked by engine compatibility notice");
    window.dispatchEvent(new Event("dbx:startup-ready"));
    return;
  }
  // Install before log capture, appearance hydration and module-level reads
  // in i18n and the stores. All desktop windows share this bootstrap.
  try {
    await installDesktopLocalStorage();
  } catch (error) {
    renderStartupError(error, true);
    return;
  }
  installDebugLogCapture();
  // Pinia devtools read window.localStorage during module evaluation.
  const [, { createPinia }] = await Promise.all([hydrateAppAppearance(), import("pinia")]);
  if (new URLSearchParams(window.location.search).get("tabDragPreview") === "1") {
    const [{ default: i18n, loadSavedLocale }, { default: Preview }] = await Promise.all([import("./i18n"), import("./components/layout/TabDragPreviewWindow.vue")]);
    await loadSavedLocale();
    createApp(Preview).use(createPinia()).use(i18n).mount("#root");
    window.dispatchEvent(new Event("dbx:startup-ready"));
    return;
  }
  // A floating plugin window is a widget, not the workbench: it mounts its own
  // root (one plugin workbench on a transparent page) and skips StartupGate/App,
  // so shell singletons — authentication, tab restore, update prompts — stay in
  // the main window instead of booting a second time per widget.
  if (isFloatingPluginWindow()) {
    if (isTauriRuntime()) {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().onCloseRequested(async (event) => {
        try {
          await flushDesktopStorageForClose();
        } catch {
          event.preventDefault();
        }
      });
    }
    const [{ default: i18n, loadSavedLocale }, { default: PluginFloatingWindow }] = await Promise.all([import("./i18n"), import("@/components/plugins/PluginFloatingWindow.vue")]);
    const localeReady = loadSavedLocale();
    const floatingApp = createApp(PluginFloatingWindow, { localeReady });
    floatingApp.use(createPinia());
    floatingApp.use(i18n);
    floatingApp.mount("#root");
    // The inline startup guard in index.html swallows Escape until this fires; a
    // widget has no startup wizard, so release it as soon as the root is mounted.
    window.dispatchEvent(new Event("dbx:startup-ready"));
    void localeReady.catch(() => {});
    return;
  }
  const [{ default: i18n, loadSavedLocale }, { default: App }] = await Promise.all([import("./i18n"), import("./StartupGate.vue")]);
  console.log("[STARTUP] frontend modules loaded");
  const localeReady = loadSavedLocale();
  const app = createApp(App, { localeReady });
  app.use(createPinia());
  app.use(i18n);
  app.mount("#root");
  markStartupPhase("gate-mounted");
  void localeReady.then(() => window.dispatchEvent(new Event("dbx:startup-ready"))).catch(() => {});
  console.log("[STARTUP] vue mounted");

  installGlobalInputAttrs();
}

installStartupErrorHandlers();
applyLegacyWebViewClass();
// WebKitGTK 2.54 can dispatch copy/cut twice for one keydown in CodeMirror
// editors, cutting two lines for a single Ctrl+X. Guard Linux desktop only.
if (getPlatform() === "linux" && isTauriRuntime()) installWebKitClipboardGuard();
void bootstrap().catch(renderStartupError);
