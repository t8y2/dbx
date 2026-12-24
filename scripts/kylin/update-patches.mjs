// Only the GTK build has this bridge. Don't impersonate Tauri, which would
// also switch SQL, plugin and file commands away from their HTTP backend.
const app = "apps/desktop/src/App.vue";
const http = "apps/desktop/src/lib/backend/http.ts";
const updater = "apps/desktop/src/composables/useAppUpdater.ts";
const dialog = "apps/desktop/src/components/layout/UpdateDialog.vue";
const patch = (file, name, from, to) => ({ file, name: "deb-" + name, from, to });
const bridge = '(globalThis as unknown as { __DBX_DEB_UPDATE__?: <T>(op: string, args?: object) => Promise<T> }).__DBX_DEB_UPDATE__';
const route = (name, signature, call) => patch(http, name, signature, signature + "\n  if (debUpdate) return debUpdate(" + call + ");");
export const updatePatches = [
  patch(http, "bridge", "export async function checkForUpdates(", "const debUpdate = " + bridge + ";\n\nexport async function checkForUpdates("),
  route("check", 'export async function checkForUpdates(locale?: string, source?: UpdateDownloadSource, channel: UpdateChannel = "stable"): Promise<UpdateInfo> {', '"check"'),
  route("download", 'export async function downloadUpdate(_source: UpdateDownloadSource, _latestVersion: string, _attemptId: string, _releaseNotes?: string, _channel: UpdateChannel = "stable", _releaseTag?: string): Promise<DownloadedUpdate> {', '"download", { version: _latestVersion, attempt: _attemptId }'),
  route("get", 'export async function getDownloadedUpdate(): Promise<DownloadedUpdate | null> {', '"get"'),
  route("install", "export async function installDownloadedUpdate(_cacheId: string, _expectedVersion: string): Promise<void> {", '"install", { cache: _cacheId, version: _expectedVersion }'),
  route("restart", "export async function relaunchApp(): Promise<void> {", '"restart"'),
  patch(http, "cancel", "export async function cancelUpdateDownload(_attemptId: string): Promise<void> {}", 'export async function cancelUpdateDownload(_attemptId: string): Promise<void> { if (debUpdate) await debUpdate("cancel", { attempt: _attemptId }); }'),
  patch(http, "discard", "export async function discardDownloadedUpdate(_cacheId: string): Promise<void> {}", 'export async function discardDownloadedUpdate(_cacheId: string): Promise<void> { if (debUpdate) await debUpdate("discard", { cache: _cacheId }); }'),
  patch(updater, "runtime", "const updaterDisabled = import.meta.env.VITE_DBX_DISABLE_UPDATER", "const debUpdate = " + bridge + ";\n  const updaterDisabled = import.meta.env.VITE_DBX_DISABLE_UPDATER"),
  patch(updater, "revision", "  const match = normalizeUpdateVersion(version).match(",
    `  // Debian package revisions sort after the matching upstream version.
  const deb = normalizeUpdateVersion(version).match(/^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([1-9]\\d*))?$/);
  if (deb && ${bridge}) return { core: [deb[1], deb[2], deb[3]], prerelease: [], revision: deb[4] ?? "0" };
  const match = normalizeUpdateVersion(version).match(`),
  patch(updater, "revision-type", "interface ParsedUpdateVersion {", "interface ParsedUpdateVersion {\n  revision?: string;"),
  patch(updater, "revision-order", "  if (!left.prerelease.length || !right.prerelease.length) {",
    '  if (left.revision && right.revision) return compareNumericVersionIdentifier(left.revision, right.revision);\n  if (!left.prerelease.length || !right.prerelease.length) {'),
  patch(updater, "stable", '() => settingsStore.editorSettings.updateChannel ?? "stable"', '() => debUpdate ? "stable" : settingsStore.editorSettings.updateChannel ?? "stable"'),
  patch(updater, "check-enabled", "canDownloadAndInstallUpdate(info, isTauriRuntime())", "canDownloadAndInstallUpdate(info, !!debUpdate || isTauriRuntime())"),
  patch(updater, "download-enabled", "canDownloadAndInstallUpdate(updateInfo.value, isTauriRuntime())", "canDownloadAndInstallUpdate(updateInfo.value, !!debUpdate || isTauriRuntime())"),
  patch(updater, "install-enabled", "if (!isTauriRuntime() || isInstallingUpdate.value", "if ((!debUpdate && !isTauriRuntime()) || isInstallingUpdate.value"),
  patch(updater, "progress",
    `        const { listen } = await import("@tauri-apps/api/event");
        unlisten = await listen<UpdateDownloadProgress>("update-download-progress", ({ payload }) => {
          if (token !== generation || payload.attempt_id !== attemptId || payload.version !== version) return;
          applyDownloadProgress(payload);
        });`,
    `        const onProgress = (payload: UpdateDownloadProgress) => {
          if (token !== generation || payload.attempt_id !== attemptId || payload.version !== version) return;
          applyDownloadProgress(payload);
        };
        if (debUpdate) {
          const listener = (event: Event) => onProgress((event as CustomEvent<UpdateDownloadProgress>).detail);
          window.addEventListener("dbx-update-progress", listener);
          unlisten = () => window.removeEventListener("dbx-update-progress", listener);
        } else {
          const { listen } = await import("@tauri-apps/api/event");
          unlisten = await listen<UpdateDownloadProgress>("update-download-progress", ({ payload }) => onProgress(payload));
        }`),
  patch(updater, "release-link", "  const normalizedSource = normalizeUpdateDownloadSource(source);", "  if (" + bridge + ") return info?.release_url || fallbackUrl;\n  const normalizedSource = normalizeUpdateDownloadSource(source);"),
  patch(app, "startup", "        if (isDesktop) {\n          updateWindowReady = true;", '        if (isDesktop || "__DBX_DEB_UPDATE__" in window) {\n          updateWindowReady = true;'),
  patch(app, "prepare", "  if (!isDesktop || updatePreparation) return;", '  if ((!isDesktop && !("__DBX_DEB_UPDATE__" in window)) || updatePreparation) return;'),
  patch(app, "transactions", "tab.isCancelling || tab.isExplaining || tab.txnSessionId", 'tab.isCancelling || tab.isExplaining || tab.txnSessionId || tab.autoCommitOpenTransaction || tab.txnStatus === "opening" || tab.txnStatus === "ending"'),
  patch(app, "available", "hasUpdateAvailable.value && isDesktop,", 'hasUpdateAvailable.value && (isDesktop || "__DBX_DEB_UPDATE__" in window),'),
  patch(app, "can-install", "canDownloadAndInstallUpdate(updateInfo.value, isDesktop)", 'canDownloadAndInstallUpdate(updateInfo.value, isDesktop || "__DBX_DEB_UPDATE__" in window)'),
  patch("apps/desktop/src/lib/app/updatePreparation.ts", "barrier",
    '  const { listen, emit, emitTo } = await import("@tauri-apps/api/event");',
    `  if ("__DBX_DEB_UPDATE__" in window) {
    // The shell refuses installation while secondary windows are open.
    return {
      async prepare() {
        const release = acquireUpdateBarrier();
        try {
          participant.assertSafe();
          assertUpdateSafe();
          await participant.persist();
          participant.assertSafe();
          assertUpdateSafe();
          return release;
        } catch (error) {
          release();
          throw error;
        }
      },
      dispose() {},
    };
  }
  const { listen, emit, emitTo } = await import("@tauri-apps/api/event");`),
  patch(dialog, "controls", "const isDesktop = isTauriRuntime() || isUpdatePreviewMockEnabled();", 'const isDesktop = isTauriRuntime() || isUpdatePreviewMockEnabled() || "__DBX_DEB_UPDATE__" in globalThis;'),
  patch(dialog, "manual", '{{ t("updates.windows7ManualUpdate") }}', '{{ isEmbeddedShell ? "请在发布页下载对应架构的安装包。系统安装的 DEB 支持应用内升级。" : t("updates.windows7ManualUpdate") }}'),
  patch(dialog, "source", 'v-if="!updateReady && !isInstallingUpdate && !updateDownloaded && (updateInfo?.update_available || updateCheckFailed)"', 'v-if="!isEmbeddedShell && !updateReady && !isInstallingUpdate && !updateDownloaded && (updateInfo?.update_available || updateCheckFailed)"'),
];
