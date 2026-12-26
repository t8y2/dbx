// The compatibility frontend is built from the 0.6.79 tree, independently
// of the GTK binary. Keep the replacements checked and repeatable.
const app = "apps/desktop/src/App.vue";
const tree = "apps/desktop/src/components/sidebar/ConnectionTree.vue";
const treeItem = "apps/desktop/src/components/sidebar/TreeItem.vue";
const group = "apps/desktop/src/components/layout/EditorGroup.vue";
const workspace = "apps/desktop/src/components/layout/SqlEditorWorkspace.vue";
const tabBar = "apps/desktop/src/components/layout/EditorGroupTabBar.vue";
const editor = "apps/desktop/src/components/editor/EditorSettingsDialog.vue";
const theme = "apps/desktop/src/composables/useTheme.ts";
const patch = (file, name, from, to) => ({ file, name, from, to });

export const workspacePatches = [
  // The WebKit fallback is postprocessed after Vite hashes the assets. Give
  // the scoped defaults a fresh CSS URL for upgrades with immutable caches.
  patch("apps/desktop/src/styles/globals.css", "shell-style-cache-version",
    '@import "./tokens.css";', '@import "./tokens.css";\n:root { --dbx-kylin-style-version: 2; }'),
  // The toolbar is shared by SQL tabs. Reuse its controls when returning
  // from other views, and release them when the last SQL tab is closed.
  patch(group, "shell-cache-query-toolbar",
    '      <EditorToolbar\n        v-if="activeTab && showGroupToolbar"',
    '      <KeepAlive v-if="groupTabs.some(tab => tab.mode === \'query\')">\n      <EditorToolbar\n        v-if="activeTab && showGroupToolbar"'),
  patch(group, "shell-cache-query-toolbar-end",
    '        @clear-default-database="activeTab && toolbar.clearDefaultDatabase(activeTab.id)"\n      />',
    '        @clear-default-database="activeTab && toolbar.clearDefaultDatabase(activeTab.id)"\n      />\n      </KeepAlive>'),
  // Retain the last shared result across non-SQL tabs on Kylin. Split results
  // still follow their own host. Explicit collapse, eviction and close release
  // the retained surface.
  patch(workspace, "shell-cache-result-owner",
    "  const tab = sharedResultTab.value;\n  return tab ? [{ key: SHARED_RESULT_HOST, tab, target: resultTargets.get(SHARED_RESULT_HOST) }] : [];",
    `  const owner = sharedResultTab.value ? undefined : queryStore.tabs.find(tab => tab.id === lastFocusedQueryTabId.value);
  const tab = sharedResultTab.value ?? (owner?.mode === "query" && !owner.resultEvicted && resultPaneVisible(owner) ? owner : undefined);
  return tab ? [{ key: SHARED_RESULT_HOST, tab, target: resultTargets.get(SHARED_RESULT_HOST) }] : [];`),
  patch(workspace, "shell-result-visibility",
    "function setResultTarget(key: string, target: unknown) {",
    `function showKylinResultHost(host: (typeof resultHosts.value)[number]): boolean {
  return host.key !== SHARED_RESULT_HOST || sharedResultTab.value?.id === host.tab.id;
}

function setResultTarget(key: string, target: unknown) {`),
  patch(workspace, "shell-hide-inactive-result",
    '              :data-workspace-result-host="host.key"\n              :data-shared-result-surface="host.key === SHARED_RESULT_HOST ? \'\' : undefined"',
    '              v-show="showKylinResultHost(host)"\n              :data-workspace-result-host="showKylinResultHost(host) ? host.key : undefined"\n              :data-shared-result-surface="host.key === SHARED_RESULT_HOST && showKylinResultHost(host) ? \'\' : undefined"'),
  patch(workspace, "shell-cache-result-start",
    '              <QueryResultSurface\n                :ref="(surface) => setResultSurface(host.key, surface)"',
    '              <KeepAlive :max="1">\n              <QueryResultSurface v-if="showKylinResultHost(host)"\n                :ref="(surface) => setResultSurface(host.key, surface)"'),
  patch(workspace, "shell-cache-result-end",
    '              />\n            </div>\n          </FocusScope>\n        </Teleport>',
    '              />\n              </KeepAlive>\n            </div>\n          </FocusScope>\n        </Teleport>'),
  // On Kylin WebKitGTK 2.38, closing a modal can leave descendants of an
  // inline-size container inheriting pointer-events:none after body unlocks.
  // Use the measured viewport for row tints and search, keeping modal locks intact.
  { ...patch(tree, "shell-tree-container", "  container-type: inline-size;", "  container-type: normal;"), replaceAll: true },
  patch(tree, "shell-tree-viewport-width",
    '"--sidebar-tree-content-width": `${sidebarTreeContentWidth.value}px`',
    '"--sidebar-tree-content-width": `${sidebarTreeContentWidth.value}px`, "--sidebar-tree-viewport-width": `${sidebarScrollMetrics.value.clientWidth}px`'),
  ...[tree, treeItem].map((file) => ({
    ...patch(file, file === tree ? "shell-tree-search-width" : "shell-tree-tint-width",
      "100cqw", "var(--sidebar-tree-viewport-width, 100%)"),
    replaceAll: true,
  })),
  // Parse the editor chunk off the first click. Do not fetch any table metadata.
  patch(app, "shell-warm-structure-editor", "const windowContext = resolveWindowContext();",
    `const windowContext = resolveWindowContext();
if (isEmbeddedShell) {
  watch(() => connectionStore.connectedIds.size > 0, (connected) => {
    if (!connected) return;
    const warm = () => {
      if (connectionStore.connectedIds.size) void import("@/components/structure/TableStructureEditor.vue").catch(() => {});
    };
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(warm, { timeout: 1500 });
    else window.setTimeout(warm, 250);
  }, { once: true });
}`),
  // WebKit invalidates every descendant for html.dbx-tab-dragging body *.
  // Preserve the selectstart guard and iframe protection on pointerdown,
  // but only disable text selection globally after crossing the threshold.
  patch("apps/desktop/src/styles/globals.css", "drag-only-selection",
    "html:root.dbx-tab-dragging body,\nhtml:root.dbx-tab-dragging body *",
    "html:root.dbx-tab-moving body,\nhtml:root.dbx-tab-moving body *"),
  ...[["tabGroupDrag", "releaseTabGroupDragSelection"], ["drag", "releaseTabDragSelection"]].flatMap(([drag, release]) => [
    patch(tabBar, `${drag}-start`, `    ${drag}.active = true;`,
      `    ${drag}.active = true;\n    document.documentElement.classList.add("dbx-tab-moving");`),
    patch(tabBar, `${drag}-end`, `  ${release}?.();\n  ${release} = undefined;`,
      `  if (${release}) document.documentElement.classList.remove("dbx-tab-moving");\n  ${release}?.();\n  ${release} = undefined;`),
  ]),
  patch(app, "shell-zoom",
    '    const { getCurrentWebview } = await import("@tauri-apps/api/webview");\n    await getCurrentWebview().setZoom(scale);',
    `    const shell = (window as unknown as { __DBX_SHELL__?: { setZoom?: (value: number) => void } }).__DBX_SHELL__;
    if (shell?.setZoom) return shell.setZoom(scale);
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().setZoom(scale);`),
  patch(app, "shell-apply-zoom", "if (isDesktop) uiScaleApplyQueue.request(scale);", "if (isDesktop || isEmbeddedShell) uiScaleApplyQueue.request(scale);"),
  patch(app, "shell-zoom-shortcuts", "if (isDesktop && isGlobalUiZoomTarget(e.target))", "if ((isDesktop || isEmbeddedShell) && isGlobalUiZoomTarget(e.target))"),
  patch(app, "shell-zoom-layout", "(isDesktop ? appShellMinSizeStyleForScale", "((isDesktop || isEmbeddedShell) ? appShellMinSizeStyleForScale"),
  patch(theme, "shell-theme",
    "  systemPrefersDark.value = mediaQuery.matches;\n  const onChange = (event: MediaQueryListEvent) => {\n    systemPrefersDark.value = event.matches;",
    `  const syncTheme = () => {
    const shell = (window as unknown as { __DBX_SHELL__?: { dark?: boolean } }).__DBX_SHELL__;
    const dark = shell?.dark ?? mediaQuery?.matches ?? false;
    if (dark === systemPrefersDark.value) return;
    systemPrefersDark.value = dark;`),
  patch(theme, "shell-theme-listener", '  mediaQuery.addEventListener("change", onChange);',
    `  mediaQuery.addEventListener("change", syncTheme);
  window.addEventListener("dbx-shell-theme", syncTheme);
  syncTheme();`),

  // All normal exits share the desktop prompts and persist-before-close path.
  patch("apps/desktop/src/composables/useCloseActionPrompt.ts", "shell-global-close",
    "const shellBridge = (window as unknown as", "const shellBridge = (globalThis as unknown as"),
  patch(app, "shell-close-choice",
    '  window.addEventListener("dbx-shell-request-close", () => requestAppClose("quit"));',
    `  window.addEventListener("dbx-shell-request-close", (event) => {
    if (!queryStore.isOpenTabsLoaded) return;
    event.preventDefault();
    if (pendingAppCloseAction.value || isQuitPrepared.value) return;
    const quit = (event as CustomEvent).detail === "quit";
    if (showCloseActionPrompt.value) return;
    if (!quit && !settingsStore.desktopSettings.close_action_prompted) {
      showCloseActionPrompt.value = true;
      return;
    }
    requestAppClose(quit || settingsStore.desktopSettings.quit_on_close ? "quit" : "hide");
  });`),
  patch(app, "shell-guard-drafts", "if (isDesktop || queryStore.requiresAppCloseDraftPersist)", "if (isDesktop || isEmbeddedShell || queryStore.requiresAppCloseDraftPersist)"),
  patch(app, "shell-active-ai", "isDesktop ? blockingDesktopAiRunsForQuit()", "(isDesktop || isEmbeddedShell) ? blockingDesktopAiRunsForQuit()"),
  ...["CloseAction", "AiRunsClose", "BackgroundTasksClose"].map((key) =>
    patch(app, `shell-prompt-${key}`, `v-if="isDesktop && show${key}Prompt"`, `v-if="(isDesktop || isEmbeddedShell) && show${key}Prompt"`)),
  { ...patch("apps/desktop/src/components/layout/BackgroundTasksClosePromptDialog.vue",
      "shell-task-translation", 't("app.closeWithBackgroundTasks', 't("settings.closeWithBackgroundTasks'), replaceAll: true },
  patch(app, "shell-finished-tasks", "let backgroundTasksQuitConfirmed = false;",
    `let backgroundTasksQuitConfirmed = false;
if (isEmbeddedShell) {
  // A completed task must not leave a stale "interrupt 0 tasks" prompt.
  // Cancel the pending quit, so an unattended window stays open.
  watch(trackedUpdateTaskCount, (count) => {
    if (count === 0 && showBackgroundTasksClosePrompt.value) cancelPendingAppClose();
  });
}`),
  patch(app, "shell-grid-edits", "  if (pendingAppCloseAction.value || isQuitPrepared.value || isUpdatePreparationActive()) return;",
    `  if (pendingAppCloseAction.value || isQuitPrepared.value || isUpdatePreparationActive()) return;
  if (isEmbeddedShell && action === "quit") {
    const edited = queryStore.tabs.find(tab => tab.pendingDataChangeCount || tab.hasPendingDataEditorDraft);
    if (edited) {
      queryStore.activateTab(edited.id);
      toast(edited.title + " · " + t("grid.queryPendingChangesTitle"), 6000);
      return;
    }
    const transaction = queryStore.tabs.find(tab => tab.txnSessionId);
    if (transaction) {
      queryStore.activateTab(transaction.id);
      toast(transaction.title + " · " + t("sqlFile.pendingTransaction"), 6000);
      return;
    }
  }`),
  patch(app, "shell-active-queries",
    "!backgroundTasksQuitConfirmed && activeBackgroundTaskCount.value > 0",
    "!backgroundTasksQuitConfirmed && (isEmbeddedShell ? trackedUpdateTaskCount.value : activeBackgroundTaskCount.value) > 0"),
  patch(app, "shell-task-count", ':count="activeBackgroundTaskCount" @cancel="cancelPendingAppClose"',
    ':count="isEmbeddedShell ? trackedUpdateTaskCount : activeBackgroundTaskCount" @cancel="cancelPendingAppClose"'),
  patch(editor, "shell-quit-setting",
    'v-if="!isWeb" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">\n                <div class="space-y-1">\n                  <Label for="quit-on-close"',
    'v-if="!isWeb || isEmbeddedShell" class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">\n                <div class="space-y-1">\n                  <Label for="quit-on-close"'),
  patch("apps/desktop/src/lib/backend/http.ts", "shell-finish-close",
    '  if (shellBridge && action === "quit") {\n    shellBridge.close();\n  }',
    `  if (shellBridge) {
    const shell = shellBridge as { close: () => void; finishClose?: (action: "quit" | "hide") => void };
    if (shell.finishClose) shell.finishClose(action);
    else if (action === "quit") shell.close();
  }`),
];
