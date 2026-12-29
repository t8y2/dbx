#!/usr/bin/env node
// 桌面外壳模式的源码级补丁（构建前执行，幂等，规则漂移即 fail-closed）。
//
// 修复的「web 残留」：
//   1) 右上角「退出登录」按钮。App.vue 的显示条件是 `!isDesktop && needsAuth`，
//      而外壳不是 Tauri 运行时 → isDesktop=false，按钮就出现了。点它会把一次性
//      随机口令的会话注销掉，把用户丢到一个没有密码可填的登录页。
//      壳内（index.html 注入的 window.__DBX_EMBEDDED_SHELL__ 为真）隐藏该按钮；
//      浏览器版行为不变。
//
// 用法：node scripts/kylin/patch-web-source.mjs [--root .] [--check]
//   --check 校验源码已打完补丁，不写文件
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

import { updatePatches } from "./update-patches.mjs";
import { workspacePatches } from "./workspace-patches.mjs";
import { sqlFilePatches } from "./sql-file-patches.mjs";

const RULES = [
  // 模板里不能直接写 window：Vue 编译成 _ctx.window（undefined），
  // 一旦求值就是 TypeError，Vue 会吞掉并把整棵子树渲染成空 —— 表现就是白屏。
  // 所以在 setup 里先取一个布尔常量，模板只引用它。
  {
    file: "apps/desktop/src/App.vue",
    name: "define-is-embedded-shell",
    from: "const isDesktop = isTauriRuntime();",
    to:
      "const isDesktop = isTauriRuntime();\n" +
      "// 麒麟/UOS 桌面外壳注入的标记（见 scripts/kylin/inject-web-polyfill.mjs）\n" +
      "const isEmbeddedShell = typeof window !== \"undefined\" && Boolean((window as unknown as { __DBX_EMBEDDED_SHELL__?: boolean }).__DBX_EMBEDDED_SHELL__);",
  },
  // 壳内渲染原生窗口控件（官方 Tauri Linux 版也是这样：无系统标题栏 + 自绘按钮）。
  // 动作通过 window.__DBX_SHELL__（外壳注入的 WebKit 消息桥）转给 GTK。
  {
    file: "apps/desktop/src/composables/useWindowControls.ts",
    name: "shell-window-controls",
    from: "  const showControls = shouldShowWindowControls(isMac, isDesktop);",
    to:
      '  const shellBridge = (window as unknown as { __DBX_SHELL__?: { minimize: () => void; toggleMaximize: () => void; close: () => void } }).__DBX_SHELL__;\n' +
      "  const showControls = shouldShowWindowControls(isMac, isDesktop || Boolean(shellBridge));",
  },
  {
    file: "apps/desktop/src/composables/useWindowControls.ts",
    name: "shell-window-actions",
    from: `  async function minimize() {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().minimize();
  }

  async function toggleMaximize() {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().toggleMaximize();
    setTimeout(updateWindowState, 50);
  }`,
    to: `  async function minimize() {
    if (shellBridge) {
      shellBridge.minimize();
      return;
    }
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().minimize();
  }

  async function toggleMaximize() {
    if (shellBridge) {
      shellBridge.toggleMaximize();
      return;
    }
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().toggleMaximize();
    setTimeout(updateWindowState, 50);
  }`,
  },
  {
    file: "apps/desktop/src/composables/useWindowControls.ts",
    name: "shell-close",
    from: `  async function close() {
    if (!isDesktop) return;
    await api.requestAppClose();
  }`,
    to: `  async function close() {
    if (shellBridge) {
      shellBridge.close();
      return;
    }
    if (!isDesktop) return;
    await api.requestAppClose();
  }`,
  },
  // 暴露 isEmbeddedShell，供工具栏/更新弹窗判断「壳内不该出现的 web 元素」
  {
    file: "apps/desktop/src/composables/useWindowControls.ts",
    name: "expose-is-embedded-shell",
    from: "  const showControls = shouldShowWindowControls(isMac, isDesktop || Boolean(shellBridge));",
    to:
      "  const showControls = shouldShowWindowControls(isMac, isDesktop || Boolean(shellBridge));\n" +
      "  const isEmbeddedShell = Boolean(shellBridge);",
  },
  {
    file: "apps/desktop/src/composables/useWindowControls.ts",
    name: "return-is-embedded-shell",
    from: "  return {\n    isMac,\n    isDesktop,",
    to: "  return {\n    isMac,\n    isDesktop,\n    isEmbeddedShell,",
  },
  // 左上的 DBX 品牌图标（web 版独有）
  {
    file: "apps/desktop/src/components/layout/AppToolbar.vue",
    name: "shell-hide-brand",
    from: 'v-if="!isDesktop && webLogoPosition === \'left\'"',
    to: 'v-if="!isDesktop && !isEmbeddedShell && webLogoPosition === \'left\'"',
  },
  {
    file: "apps/desktop/src/components/layout/AppToolbar.vue",
    name: "shell-toolbar-destructure",
    from: "const { isMac, isDesktop, showControls, isMaximized, isFullscreen, isAlwaysOnTop, minimize, toggleMaximize, toggleAlwaysOnTop, close } = useWindowControls();",
    to: "const { isMac, isDesktop, isEmbeddedShell, showControls, isMaximized, isFullscreen, isAlwaysOnTop, minimize, toggleMaximize, toggleAlwaysOnTop, close } = useWindowControls();",
  },
  // 更新弹窗里的 Docker 提示（壳内没有 docker 部署概念）
  {
    file: "apps/desktop/src/components/layout/UpdateDialog.vue",
    name: "shell-define-is-embedded-shell",
    from: "import { computed, ref, watch } from \"vue\";",
    to:
      "import { computed, ref, watch } from \"vue\";\n" +
      "// 桌面外壳注入的标记：壳内不展示 docker 部署相关的更新提示\n" +
      "const isEmbeddedShell = typeof window !== \"undefined\" && Boolean((window as unknown as { __DBX_EMBEDDED_SHELL__?: boolean }).__DBX_EMBEDDED_SHELL__);",
  },
  {
    file: "apps/desktop/src/components/layout/UpdateDialog.vue",
    name: "shell-hide-docker-hint",
    from: 'v-if="!isDesktop && updateInfo?.update_available"',
    to: 'v-if="!isDesktop && !isEmbeddedShell && updateInfo?.update_available"',
  },
  // 壳内启用边缘拖拽调整大小（官方 Tauri 版用同一套组件 + startResizeDragging）
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-resize-handles",
    from: '<LinuxResizeHandles v-if="drawLinuxFloatingFrame" />',
    to: '<LinuxResizeHandles v-if="drawLinuxFloatingFrame || isEmbeddedShell" />',
  },
  {
    file: "apps/desktop/src/components/layout/LinuxResizeHandles.vue",
    name: "shell-resize-geometry",
    from: "const MARGIN = 20;",
    to:
      "const SHELL_BRIDGE = (window as unknown as { __DBX_SHELL__?: { resize?: (direction: string) => void } }).__DBX_SHELL__;\n" +
      "// 壳内没有 Tauri 的透明外扩边距，把手直接贴在真实窗口边缘\n" +
      "const MARGIN = SHELL_BRIDGE ? 0 : 20;",
  },
  {
    file: "apps/desktop/src/components/layout/LinuxResizeHandles.vue",
    name: "shell-resize-action",
    from: `async function startResize(direction: ResizeDirection, event: MouseEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().startResizeDragging(direction);
}`,
    to: `async function startResize(direction: ResizeDirection, event: MouseEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  if (SHELL_BRIDGE?.resize) {
    SHELL_BRIDGE.resize(direction);
    return;
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().startResizeDragging(direction);
}`,
  },
  // 壳内把 MCP stdio 面板当作桌面端（它本来就是桌面能力），并隐藏「安全」页
  {
    file: "apps/desktop/src/components/editor/EditorSettingsDialog.vue",
    name: "shell-is-embedded-const",
    from: "const mcpTransportTab = ref<McpTransportTab>(\"stdio\");",
    to:
      "const mcpTransportTab = ref<McpTransportTab>(\"stdio\");\n" +
      "// 桌面外壳：MCP stdio 属于桌面能力，安全页在本壳内无意义（口令由外壳托管）\n" +
      "const isEmbeddedShell = typeof window !== \"undefined\" && Boolean((window as unknown as { __DBX_EMBEDDED_SHELL__?: boolean }).__DBX_EMBEDDED_SHELL__);",
  },
  // 接口类型两个 tab 不要被截断（壳内窄一点就会显示成「HTTP服…」）
  {
    file: "apps/desktop/src/components/editor/EditorSettingsDialog.vue",
    name: "shell-mcp-tab-no-truncate",
    from: '    ><span class="truncate">{{ t("settings.mcpTransportHttpService") }}</span></TabsTrigger',
    to: '    ><span class="whitespace-nowrap">{{ t("settings.mcpTransportHttpService") }}</span></TabsTrigger',
  },
  {
    file: "apps/desktop/src/components/editor/EditorSettingsDialog.vue",
    name: "shell-mcp-tab-no-shrink",
    from: 'class="min-w-0 flex-initial px-3" :title="t(\'settings.mcpTransportHttpService\')"',
    to: 'class="min-w-0 flex-none px-3" :title="t(\'settings.mcpTransportHttpService\')"',
  },
  {
    file: "apps/desktop/src/components/editor/EditorSettingsDialog.vue",
    name: "shell-mcp-stdio-panel",
    from: 'v-if="!isWeb && mcpManagementTab === \'access\' && mcpTransportTab === \'stdio\'"',
    to: 'v-if="(!isWeb || isEmbeddedShell) && mcpManagementTab === \'access\' && mcpTransportTab === \'stdio\'"',
  },
  {
    file: "apps/desktop/src/components/editor/EditorSettingsDialog.vue",
    name: "shell-hide-security-tab",
    from: '...(isWeb ? [{ value: "security" as const, label: t("settings.securityTab") }] : []),',
    to: '...((isWeb && !isEmbeddedShell) ? [{ value: "security" as const, label: t("settings.securityTab") }] : []),',
  },
  // 外壳：关闭按钮 → 走应用自己的关闭确认流程（未保存 SQL / AI 运行 / 后台任务）
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-close-request-listener",
    alreadyWhen: 'window.addEventListener("dbx-shell-request-close"',
    from: "function requestUnsavedTabsCloseConfirmation(action: AppCloseAction): boolean {",
    to:
      "// 桌面外壳注入：窗口关闭按钮转成应用内关闭流程\n" +
      "if (typeof window !== \"undefined\") {\n" +
      "  window.addEventListener(\"dbx-shell-request-close\", () => requestAppClose(\"quit\"));\n" +
      "}\n\n" +
      "function requestUnsavedTabsCloseConfirmation(action: AppCloseAction): boolean {",
  },
  {
    file: "apps/desktop/src/composables/useCloseActionPrompt.ts",
    name: "shell-allow-close-action",
    alreadyWhen: "if (!isTauriRuntime() && !shellBridge) return;",
    from: "  async function performCloseAction(action: AppCloseAction) {\n    if (!isTauriRuntime()) return;",
    to:
      "  async function performCloseAction(action: AppCloseAction) {\n" +
      "    // 桌面外壳没有 Tauri，但同样能完成关闭动作（经 __DBX_SHELL__ 桥）\n" +
      "    const shellBridge = (window as unknown as { __DBX_SHELL__?: { close: () => void } }).__DBX_SHELL__;\n" +
      "    if (!isTauriRuntime() && !shellBridge) return;",
  },
  {
    file: "apps/desktop/src/lib/backend/http.ts",
    name: "shell-complete-app-close",
    alreadyWhen: "export async function completeAppClose(action:",
    from: `export async function completeAppClose(_action: "quit" | "hide", _quitRequestId?: string): Promise<void> {
  return undefined;
}`,
    to: `export async function completeAppClose(action: "quit" | "hide", _quitRequestId?: string): Promise<void> {
  // 桌面外壳：确认退出后由外壳真正关窗/停后端
  const shellBridge = (window as unknown as { __DBX_SHELL__?: { close: () => void } }).__DBX_SHELL__;
  if (shellBridge && action === "quit") {
    shellBridge.close();
  }
  return undefined;
}`,
  },
  // 外壳：打开文件 / dbx:// 深链（OS 双击、二次启动转发）
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-open-target-listeners",
    from: "async function openConnectionDeepLink(url: string) {",
    alreadyWhen: "async function openSqlFileFromShell",
    to: `// 桌面外壳注入：OS 打开 .sql 文件或 dbx:// 深链时复用应用自身的打开逻辑
async function openSqlFileFromShell(payload: { path: string; name: string; content: string }) {
  await desktopOpenTabsRestorationBarrier?.settled;
  const target = resolveExternalSqlFileTarget(
    payload.path,
    (savedConnectionId) => !!connectionStore.getConfig(savedConnectionId),
    unassociatedExternalSqlFileTarget(),
  );
  const tabId = queryStore.openExternalSqlFile(
    target.connectionId,
    target.database,
    payload.path,
    payload.content,
    undefined,
    target.catalog,
    target.schema,
    undefined,
    "auto",
  );
  queryStore.switchTab(tabId);
}

if (typeof window !== "undefined") {
  window.addEventListener("dbx-shell-open-target", () => {
    const payload = (window as unknown as { __dbxPendingOpen?: { kind?: string; path?: string; name?: string; content?: string; url?: string; limitMb?: number } }).__dbxPendingOpen;
    if (!payload) return;
    (window as unknown as { __dbxPendingOpen?: unknown }).__dbxPendingOpen = undefined;
    if (payload.kind === "file" && payload.path && payload.content !== undefined) {
      void openSqlFileFromShell({ path: payload.path, name: payload.name ?? "", content: payload.content });
      return;
    }
    if (payload.kind === "too-large") {
      const name = payload.name || payload.path || "";
      toast(t("sqlFileTree.openFailedGeneric", { message: name + " > " + payload.limitMb + "MB" }), 6000);
      return;
    }
    if (payload.kind === "url" && payload.url) {
      const url = payload.url;
      if (url.includes("://connection/")) void openConnectionDeepLink(url);
      else if (url.includes("://ai/")) void openAiConfigDeepLink(url);
      else void openConnectionDeepLink(url);
    }
  });
}

async function openConnectionDeepLink(url: string) {`,
  },
  // 多窗口：标签拖出成独立窗口时，用外壳的多窗口能力（共享同一 WebContext 会话）
  {
    file: "apps/desktop/src/lib/app/detachedTabWindow.ts",
    name: "shell-detached-window",
    from: 'export async function openDetachedTabWindow(tabId: string, title: string, position?: DetachedWindowOpenPosition): Promise<DetachedWindowOpenResult> {\n  if (!isTauriRuntime()) return { opened: false, error: "Detached windows are only available in the desktop app." };',
    to:
      'export async function openDetachedTabWindow(tabId: string, title: string, position?: DetachedWindowOpenPosition): Promise<DetachedWindowOpenResult> {\n' +
      '  // 桌面外壳：没有 Tauri，但壳提供了多窗口能力（同一 WebContext，会话共享）\n' +
      '  const shellWindowBridge = (globalThis as unknown as { __DBX_SHELL__?: { openWindow?: (label: string, url: string) => void } }).__DBX_SHELL__;\n' +
      '  if (shellWindowBridge?.openWindow) {\n' +
      '    shellWindowBridge.openWindow(detachedWindowLabel(tabId), detachedWindowUrl(tabId));\n' +
      '    return { opened: true };\n' +
      '  }\n' +
      '  if (!isTauriRuntime()) return { opened: false, error: "Detached windows are only available in the desktop app." };',
  },
  // 脱离窗口的内容交接：Web 形态原本是空实现；壳内多个窗口同源，用 localStorage 共享
  {
    file: "apps/desktop/src/lib/backend/http.ts",
    name: "shell-detached-handoff-storage",
    from: `export async function saveDetachedTabHandoff(_tabId: string, _handoff: DetachedTabHandoff): Promise<void> {}

export async function loadDetachedTabHandoff(_tabId: string): Promise<DetachedTabHandoff | null> {
  return null;
}

export async function listDetachedTabHandoffs(): Promise<DetachedTabHandoff[]> {
  return [];
}

export async function deleteDetachedTabHandoff(_tabId: string): Promise<void> {}`,
    to: `const DETACHED_HANDOFF_STORAGE_KEY = "dbx-shell-detached-handoffs";

function readDetachedHandoffs(): Record<string, DetachedTabHandoff> {
  try {
    const raw = globalThis.localStorage?.getItem(DETACHED_HANDOFF_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, DetachedTabHandoff>) : {};
  } catch {
    return {};
  }
}

function writeDetachedHandoffs(map: Record<string, DetachedTabHandoff>): void {
  try {
    globalThis.localStorage?.setItem(DETACHED_HANDOFF_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* 存储不可用时忽略：窗口仍可打开，只是拿不到交接内容 */
  }
}

export async function saveDetachedTabHandoff(tabId: string, handoff: DetachedTabHandoff): Promise<void> {
  const map = readDetachedHandoffs();
  map[tabId] = handoff;
  writeDetachedHandoffs(map);
}

export async function loadDetachedTabHandoff(tabId: string): Promise<DetachedTabHandoff | null> {
  return readDetachedHandoffs()[tabId] ?? null;
}

export async function listDetachedTabHandoffs(): Promise<DetachedTabHandoff[]> {
  return Object.values(readDetachedHandoffs());
}

export async function deleteDetachedTabHandoff(tabId: string): Promise<void> {
  const map = readDetachedHandoffs();
  delete map[tabId];
  writeDetachedHandoffs(map);
}`,
  },
  // 系统通知：窗口不在前台时，把 toast 同时发到系统通知（后台任务完成/失败等）
  {
    file: "apps/desktop/src/composables/useToast.ts",
    name: "shell-toast-notification",
    from: "    toastState.message.value = msg;",
    alreadyWhen: "shellNotify?.notify",
    to: `    // 桌面外壳：窗口不在前台时同步发一条系统通知
    const shellNotify = (window as unknown as { __DBX_SHELL__?: { notify?: (title: string, body: string) => void } }).__DBX_SHELL__;
    const shellActive = (window as unknown as { __DBX_SHELL_ACTIVE__?: boolean }).__DBX_SHELL_ACTIVE__;
    if (shellNotify?.notify && typeof msg === "string" && msg.trim() && (document.hidden || !document.hasFocus() || shellActive === false)) {
      try {
        shellNotify.notify("DBX", msg.trim().slice(0, 200));
      } catch {
        /* 通知失败不影响页面内提示 */
      }
    }
    toastState.message.value = msg;`,
  },
  // 剪贴板：壳内走 GTK 剪贴板桥（WebKit 的异步剪贴板在无手势时会被拒）
  {
    file: "apps/desktop/src/lib/common/clipboard.ts",
    name: "shell-copy-to-clipboard",
    from: `export async function copyToClipboard(text: string, env: ClipboardEnvironment = globalThis as unknown as ClipboardEnvironment): Promise<void> {
  const platform = getPlatform();
  text = clipboardLineEndings(text, platform);
`,
    to: `export async function copyToClipboard(text: string, env: ClipboardEnvironment = globalThis as unknown as ClipboardEnvironment): Promise<void> {
  const platform = getPlatform();
  text = clipboardLineEndings(text, platform);

  // 桌面外壳：GTK 剪贴板不受 WebKit 手势限制
  const shellClipboard = (globalThis as unknown as { __DBX_SHELL__?: { setClipboard?: (text: string, html?: string) => void } }).__DBX_SHELL__;
  if (shellClipboard?.setClipboard) {
    shellClipboard.setClipboard(text);
    recordClipboardWrite();
    return;
  }
`,
  },
  // 多窗口入口：壳内也允许「在新窗口打开」（原本只给 Tauri 桌面端）
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-bridge-const",
    from: "const isEmbeddedShell = typeof window !== \"undefined\" && Boolean((window as unknown as { __DBX_EMBEDDED_SHELL__?: boolean }).__DBX_EMBEDDED_SHELL__);",
    to:
      "const isEmbeddedShell = typeof window !== \"undefined\" && Boolean((window as unknown as { __DBX_EMBEDDED_SHELL__?: boolean }).__DBX_EMBEDDED_SHELL__);\n" +
      "// 壳的消息桥（开窗/通知/剪贴板/关闭）\n" +
      "const shellBridge = typeof window !== \"undefined\" ? (window as unknown as { __DBX_SHELL__?: { openWindow?: (label: string, url: string) => void } }).__DBX_SHELL__ : undefined;",
  },
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-hide-detach-entry",
    from: ':can-detach-tabs="isDesktop || Boolean(shellBridge)"',
    to: ':can-detach-tabs="isDesktop"',
    replaceAll: true,
  },
  {
    file: "apps/desktop/src/components/ui/dialog/DialogOverlay.vue",
    name: "shell-dialog-drag-bar",
    from: '<div v-if="isDesktop" aria-hidden="true" class="fixed inset-x-0 top-0 h-10 pointer-events-auto" data-tauri-drag-region @pointerdown="startWindowDrag" />',
    to: '<div v-if="isDesktop || Boolean(shellDialogBridge)" aria-hidden="true" class="fixed inset-x-0 top-0 h-10 pointer-events-auto" data-tauri-drag-region @pointerdown="startWindowDrag" />',
  },
  {
    file: "apps/desktop/src/components/ui/dialog/DialogOverlay.vue",
    name: "shell-dialog-drag-bridge",
    from: "const isDesktop = isTauriRuntime();",
    to: `const isDesktop = isTauriRuntime();
const shellDialogBridge = typeof window !== "undefined" ? (window as unknown as { __DBX_SHELL__?: { toggleMaximize?: () => void } }).__DBX_SHELL__ : undefined;`,
  },
  {
    file: "apps/desktop/src/components/ui/dialog/DialogOverlay.vue",
    name: "shell-dialog-drag-dispatch",
    from: "  if (!isDesktop || event.button !== 0) return;",
    to: `  if (event.button !== 0) return;
  if (shellDialogBridge) {
    if (event.detail >= 2) shellDialogBridge.toggleMaximize?.();
    return; // 拖动由外壳的 data-tauri-drag-region 监听统一处理
  }
  if (!isDesktop) return;`,
  },
  // 右键「在新窗口打开」：原本走 tabWindowTransfer（Tauri 专用，壳内直接 return）。
  // 壳内改成派发应用自己的 detach 请求事件，复用已接好的壳开窗通道。
  {
    file: "apps/desktop/src/composables/useTabWindowTransfer.ts",
    name: "shell-open-tabs-in-new-window",
    alreadyWhen: "dbx:detach-tab-request",
    from: `  async function openTabsInNewWindow(tabs: readonly QueryTab[]) {
    if (!isTauriRuntime()) return;`,
    to: `  async function openTabsInNewWindow(tabs: readonly QueryTab[]) {
    // 桌面外壳：没有 Tauri 的窗口迁移，直接走应用自身的 detach 请求（壳负责开窗）
    const shellWindowBridge = (globalThis as unknown as { __DBX_SHELL__?: { openWindow?: (label: string, url: string) => void } }).__DBX_SHELL__;
    if (!isTauriRuntime()) {
      if (shellWindowBridge?.openWindow) {
        // 只分离第一个：批量调用（如“全部移动”）时不应该为每个标签各开一个窗口
        const first = tabs[0];
        if (first) window.dispatchEvent(new CustomEvent("dbx:detach-tab-request", { detail: { tabId: first.id } }));
      }
      return;
    }`,
  },
  // 壳内也要能识别「独立窗口」上下文：原本非 Tauri 一律当成主窗口，
  // 导致拖出/新窗口打开后显示的是完整应用而不是单个标签。
  {
    file: "apps/desktop/src/lib/app/windowContext.ts",
    name: "shell-window-context",
    from: `export function resolveWindowContext(): WindowContext {
  if (cachedContext) return cachedContext;
  if (!isTauriRuntime()) {`,
    to: `export function resolveWindowContext(): WindowContext {
  if (cachedContext) return cachedContext;
  const shellWindowBridge = (globalThis as unknown as { __DBX_SHELL__?: { openWindow?: unknown } }).__DBX_SHELL__;
  if (!isTauriRuntime() && !shellWindowBridge) {`,
  },
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-detach-close-source-tab",
    from: `    const result = await openDetachedTabWindow(tab.id, tab.title, position);
    if (!result.opened) {`,
    to: `    const result = await openDetachedTabWindow(tab.id, tab.title, position);
    if (result.opened && shellBridge?.openWindow) {
      // 壳内没有窗口迁移协议：独立窗口开出后，把主窗口这份标签关掉，避免两处各一份
      queryStore.closeTab(tab.id, { force: true });
    }
    if (!result.opened) {`,
  },
  // 独立窗口：Tauri 的 emit/listen 在壳内必抛，后续事件绑定会被打断（按钮/拖动全失效）
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-detached-init-no-emit",
    alreadyWhen: "shellDetachedSafeEmit",
    from: `  const { emit } = await import("@tauri-apps/api/event");
  await emit("dbx:detached-tab-ready", { tabId: detachedContextTabId, revision: handoff.revision });`,
    to: `  // 壳内没有 Tauri 事件总线：跳过 emit（否则抛错会打断后续初始化）
  const shellDetachedSafeEmit = (window as unknown as { __DBX_SHELL__?: { closeWindow?: (label: string) => void } }).__DBX_SHELL__;
  if (!shellDetachedSafeEmit) {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("dbx:detached-tab-ready", { tabId: detachedContextTabId, revision: handoff.revision });
  }`,
  },
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-detached-return",
    alreadyWhen: "shellDetachedReturnBridge.closeWindow(windowContext.windowLabel)",
    from: `    detachedCloseInProgress = true;
    await emitDetachedEvent("dbx:detached-tab-return-requested", { tabId: detachedContextTabId, revision: handoff.revision, reason });`,
    to: `    detachedCloseInProgress = true;
    // 壳内：没有窗口迁移协议，「返回主窗口」退化为关闭本窗口（标签内容已写回 handoff）
    const shellDetachedReturnBridge = (window as unknown as { __DBX_SHELL__?: { closeWindow?: (label: string) => void } }).__DBX_SHELL__;
    if (shellDetachedReturnBridge?.closeWindow) {
      shellDetachedReturnBridge.closeWindow(windowContext.windowLabel);
      return;
    }
    await emitDetachedEvent("dbx:detached-tab-return-requested", { tabId: detachedContextTabId, revision: handoff.revision, reason });`,
  },
  {
    file: "apps/desktop/src/composables/useTabWindowTransfer.ts",
    name: "shell-close-empty-window",
    alreadyWhen: "shellCloseEmptyBridge",
    from: `    const canClose = () => isTauriRuntime() && currentWindowLabel.value.startsWith("dbx-tab-") && queryStore.isOpenTabsLoaded && queryStore.tabs.length === 0 && options.canCloseEmptyWindow?.() !== false && !tabWindowTransferListenerUnmounted;`,
    to: `    const shellCloseEmptyBridge = (window as unknown as { __DBX_SHELL__?: { closeWindow?: (label: string) => void } }).__DBX_SHELL__;
    const canClose = () =>
      (isTauriRuntime() || Boolean(shellCloseEmptyBridge?.closeWindow)) &&
      (currentWindowLabel.value.startsWith("dbx-tab-") || currentWindowLabel.value.startsWith("detached-tab-")) &&
      queryStore.isOpenTabsLoaded &&
      queryStore.tabs.length === 0 &&
      options.canCloseEmptyWindow?.() !== false &&
      !tabWindowTransferListenerUnmounted;`,
  },
  {
    file: "apps/desktop/src/composables/useTabWindowTransfer.ts",
    name: "shell-close-empty-window-action",
    alreadyWhen: "if (bridge?.closeWindow) bridge.closeWindow",
    from: `      await queryStore.flushPendingPersist();
      if (canClose()) await requestAppClose();`,
    to: `      await queryStore.flushPendingPersist();
      if (canClose()) {
        const bridge = (window as unknown as { __DBX_SHELL__?: { closeWindow?: (label: string) => void } }).__DBX_SHELL__;
        if (bridge?.closeWindow) bridge.closeWindow(currentWindowLabel.value);
        else await requestAppClose();
      }`,
  },
  // 插件中心：顶部三个 tab 不再截断（壳内容器更窄）
  {
    file: "apps/desktop/src/components/plugins/PluginContributionsPanel.vue",
    name: "shell-plugin-tabs-nowrap",
    alreadyWhen: '<span class="whitespace-nowrap">{{ t("pluginPlatform.marketplace") }}</span>',
    from: '<Store class="size-3.5" /><span class="truncate">{{ t("pluginPlatform.marketplace") }}</span>',
    to: '<Store class="size-3.5" /><span class="whitespace-nowrap">{{ t("pluginPlatform.marketplace") }}</span>',
  },
  {
    file: "apps/desktop/src/components/plugins/PluginContributionsPanel.vue",
    name: "shell-plugin-installed-tab-nowrap",
    alreadyWhen: '<span class="whitespace-nowrap">{{ t("pluginPlatform.installed") }}</span>',
    from: '<span class="truncate">{{ t("pluginPlatform.installed") }}</span>',
    to: '<span class="whitespace-nowrap">{{ t("pluginPlatform.installed") }}</span>',
  },
  {
    file: "apps/desktop/src/components/plugins/PluginContributionsPanel.vue",
    name: "shell-plugin-settings-tab-nowrap",
    alreadyWhen: '<span class="whitespace-nowrap">{{ t("pluginPlatform.settings") }}</span>',
    from: '<Settings2 class="size-3.5" /><span class="truncate">{{ t("pluginPlatform.settings") }}</span>',
    to: '<Settings2 class="size-3.5" /><span class="whitespace-nowrap">{{ t("pluginPlatform.settings") }}</span>',
  },
  // 插件详情 4 个 tab：加间距与内边距，避免「权限与兼容性」贴住相邻项
  {
    file: "apps/desktop/src/components/plugins/PluginContributionsPanel.vue",
    name: "shell-plugin-detail-tabs-spacing",
    alreadyWhen: 'grid-cols-4 gap-1',
    from: '<TabsList class="mb-4 grid h-auto w-full grid-cols-4">',
    to: '<TabsList class="mb-4 grid h-auto w-full grid-cols-4 gap-1 [&>button]:px-2 [&>button]:whitespace-nowrap">',
  },
  // 独立窗口：头部拖动改走壳的 begin_move_drag（Tauri 事件在壳内没有接收方）
  {
    file: "apps/desktop/src/App.vue",
    name: "shell-detached-header-drag",
    alreadyWhen: "shellDetachedDragBridge",
    from: `async function handleDetachedHeaderDragStart(position: { x: number; y: number }) {
  if (!detachedContextTabId) return;
  await emitDetachedEvent("dbx:detached-tab-dragging", { tabId: detachedContextTabId, x: position.x, y: position.y });
}`,
    to: `async function handleDetachedHeaderDragStart(position: { x: number; y: number }) {
  if (!detachedContextTabId) return;
  // 壳内：直接把拖动交给 GTK，不再走 Tauri 事件
  const shellDetachedDragBridge = (window as unknown as { __DBX_SHELL__?: { moveWindow?: (x: number, y: number) => void } }).__DBX_SHELL__;
  if (shellDetachedDragBridge?.moveWindow) {
    shellDetachedDragBridge.moveWindow(position.x, position.y);
    return;
  }
  await emitDetachedEvent("dbx:detached-tab-dragging", { tabId: detachedContextTabId, x: position.x, y: position.y });
}`,
  },
  // 「关于」里的运行环境：壳内应显示桌面端 + 真实架构，而不是“Web 版 / 未知”
  // 直接改数据源：About 的所有消费者都读 getAppSupportInfo
  {
    file: "apps/desktop/src/lib/backend/http.ts",
    name: "shell-app-support-info",
    alreadyWhen: "shellInfoOverride",
    from: `export async function getAppSupportInfo(): Promise<AppSupportInfo> {
  const appVersion = await getAppVersion();
  return {
    appVersion,
    runtime: "web",
    osName: navigator.platform || "web",
    osVersion: null,
    arch: "",
    userAgent: collectBrowserSupportInfo(),
  };
}`,
    to: `export async function getAppSupportInfo(): Promise<AppSupportInfo> {
  // 桌面外壳：报告真实运行环境（壳在页面加载前注入 window.__DBX_SHELL_INFO__）
  const shellInfoOverride = (globalThis as unknown as {
    __DBX_SHELL_INFO__?: { runtime?: string; osName?: string; osVersion?: string; arch?: string; build?: string; kylin?: AppSupportInfo["kylin"] };
  }).__DBX_SHELL_INFO__;
  const appVersion = shellInfoOverride?.build || await getAppVersion();
  if (shellInfoOverride) {
    const kylin = shellInfoOverride.kylin;
    // A busy update worker or an older shell must not prevent copying support info.
    const packages = kylin && debUpdate ? await Promise.race([
      debUpdate<string[]>("packageVersions").catch(() => []),
      new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 1500)),
    ]) : [];
    return {
      kylin: kylin ? { ...kylin, packages } : undefined,
      appVersion,
      runtime: "desktop",
      osName: shellInfoOverride.osName || "Linux",
      osVersion: shellInfoOverride.osVersion ?? null,
      arch: shellInfoOverride.arch || "",
      userAgent: collectBrowserSupportInfo(),
    };
  }
  return {
    appVersion,
    runtime: "web",
    osName: navigator.platform || "web",
    osVersion: null,
    arch: "",
    userAgent: collectBrowserSupportInfo(),
  };
}`,
  },
  {
    file: "apps/desktop/src/App.vue",
    name: "hide-web-logout-in-shell",
    from: ':show-logout="!isDesktop && needsAuth"',
    to: ':show-logout="!isDesktop && needsAuth && !isEmbeddedShell"',
  },
];

function parseArgs(argv) {
  const args = { root: ".", check: false };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--root") args.root = argv[++index];
    else if (argv[index] === "--check") args.check = true;
    else if (argv[index] === "-h" || argv[index] === "--help") {
      console.log("usage: patch-web-source.mjs [--root .] [--check]");
      process.exit(0);
    }
  }
  return args;
}

// Some rules match code inserted by earlier rules. Stage the entire sequence
// in memory so a drifted anchor never leaves a partly patched checkout.
export function planSourcePatches(read) {
  const changes = new Map();
  const failures = [];
  for (const rule of [...RULES, ...workspacePatches, ...sqlFilePatches(read), ...updatePatches]) {
    const source = changes.get(rule.file) ?? read(rule.file);
    if (source.includes(rule.alreadyWhen ?? rule.to)) continue;
    if (!source.includes(rule.from)) {
      failures.push(`[${rule.name}] 规则不再匹配 ${rule.file}，上游结构变了（fail-closed）`);
      continue;
    }
    changes.set(rule.file, rule.replaceAll ? source.split(rule.from).join(rule.to) : source.replace(rule.from, rule.to));
  }
  if (failures.length) throw new Error(failures.join("\n"));
  return changes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { root, check } = parseArgs(process.argv.slice(2));
  const changes = planSourcePatches((file) => readFileSync(path.join(root, file), "utf8"));
  if (check && changes.size) {
    throw new Error(`patch-web-source: 未打补丁（--check 模式）: ${[...changes.keys()].join(", ")}`);
  }
  for (const [file, source] of changes) writeFileSync(path.join(root, file), source);
  console.log(`patch-web-source: 完成（本次改动 ${changes.size} 个文件）`);
}
