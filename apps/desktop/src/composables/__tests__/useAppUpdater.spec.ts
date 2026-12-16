// @vitest-environment happy-dom
import { createApp, defineComponent, h, reactive, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { deriveAppUpdateStatus, appUpdateCheckError, effectiveUpdateInfo, isNewerRemoteVersion, isPreparedUpdateObsolete, resolveReleaseTagUrl, resolveUpdateReleaseUrl, shouldOpenUpdateDialog, useAppUpdater } from "@/composables/useAppUpdater";
import { displayAppVersion } from "@/lib/app/promotedBuild";
const mocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  cancelUpdateDownload: vi.fn(),
  installDownloadedUpdate: vi.fn(),
  getDownloadedUpdate: vi.fn(),
  getUpdateDownloadState: vi.fn(),
  discardDownloadedUpdate: vi.fn(),
  getAppVersion: vi.fn(),
  initEditorSettings: vi.fn(),
  listen: vi.fn(),
  relaunchApp: vi.fn(),
  persist: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => mocks);
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
const settings = reactive({ updateDownloadSource: "official", updateChannel: "stable", ignoredUpdateVersion: "", updateNotificationsEnabled: true, autoDownloadUpdates: true, autoUpdateApp: true, toolbarItems: { checkUpdates: true } });
const settingsLoad = reactive({ loaded: true });
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: settings,
    get isEditorSettingsLoaded() {
      return settingsLoad.loaded;
    },
    initEditorSettings: mocks.initEditorSettings,
    updateEditorSettingsAndPersist: mocks.persist,
  }),
}));
const info = { current_version: "1.0.0", latest_version: "1.1.0", update_available: true, portable_mode: false, manual_update_only: false, release_name: "v1.1.0", release_url: "https://example.com", release_notes: "Changes" };
const cache = { cache_id: "cached", version: "1.1.0", portable_mode: false, release_url: "https://example.com", release_notes: "Changes", downloaded_at: 1 };
let app: App;
function mount(options: Parameters<typeof useAppUpdater>[0] = {}) {
  let updater!: ReturnType<typeof useAppUpdater>;
  app = createApp(
    defineComponent({
      setup() {
        updater = useAppUpdater(options);
        return () => h("div");
      },
    }),
  );
  app.use(i18n);
  app.mount(document.createElement("div"));
  return updater;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
  await nextTick();
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("VITE_DBX_DISABLE_UPDATER", "");
  settingsLoad.loaded = true;
  mocks.initEditorSettings.mockResolvedValue(undefined);
  settings.updateDownloadSource = "official";
  settings.updateChannel = "stable";
  settings.ignoredUpdateVersion = "";
  settings.updateNotificationsEnabled = true;
  settings.autoDownloadUpdates = true;
  settings.autoUpdateApp = true;
  settings.toolbarItems.checkUpdates = true;
  mocks.checkForUpdates.mockResolvedValue(info);
  mocks.downloadUpdate.mockResolvedValue(cache);
  mocks.getDownloadedUpdate.mockResolvedValue(null);
  mocks.getUpdateDownloadState.mockResolvedValue({ state: "idle" });
  mocks.getAppVersion.mockResolvedValue("1.0.0");
  mocks.listen.mockResolvedValue(vi.fn());
  mocks.persist.mockImplementation(async (values) => Object.assign(settings, values));
});
afterEach(() => {
  app?.unmount();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe("older version release pages", () => {
  it("opens the selected mirror for beta releases using the full release tag", () => {
    const releaseUrl = "https://github.com/t8y2/dbx/releases/tag/v1.1.0-beta.20261028.1";
    const beta = { ...info, channel: "beta" as const, release_tag: "v1.1.0-beta.20261028.1", release_url: releaseUrl };
    expect(resolveUpdateReleaseUrl(beta, "cnb", "fallback")).toBe("https://cnb.cool/dbxio.com/dbx/-/releases/tag/v1.1.0-beta.20261028.1");
    expect(resolveUpdateReleaseUrl(beta, "official", "fallback")).toBe(releaseUrl);
  });

  it("uses the original beta tag on CNB after promotion to stable", () => {
    expect(resolveUpdateReleaseUrl({ ...info, channel: "stable", release_tag: "v1.1.0-beta.20261028.1" }, "cnb", "fallback")).toBe("https://cnb.cool/dbxio.com/dbx/-/releases/tag/v1.1.0-beta.20261028.1");
  });

  it("maps a historical version to the matching GitHub release page", () => {
    expect(resolveReleaseTagUrl("0.5.59", "official")).toBe("https://github.com/t8y2/dbx/releases/tag/v0.5.59");
    expect(resolveReleaseTagUrl("v0.5.59", "official")).toBe("https://github.com/t8y2/dbx/releases/tag/v0.5.59");
  });

  it("uses the CNB release page when the CNB download source is selected", () => {
    expect(resolveReleaseTagUrl("v0.5.59", "cnb")).toBe("https://cnb.cool/dbxio.com/dbx/-/releases/tag/v0.5.59");
  });

  it("passes the beta release tag through to the download cache", async () => {
    settings.updateChannel = "beta";
    const betaInfo = { ...info, channel: "beta" as const, release_tag: "v1.1.0-beta.20261028.1" };
    mocks.checkForUpdates.mockResolvedValue(betaInfo);
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    expect(mocks.downloadUpdate).toHaveBeenCalledWith("official", "1.1.0", expect.any(String), "Changes", "beta", "v1.1.0-beta.20261028.1");
  });

  it("treats only strictly older releases as rollback candidates", () => {
    expect(isNewerRemoteVersion("0.5.60", "v0.5.59")).toBe(true);
    expect(isNewerRemoteVersion("0.5.60", "v0.5.60")).toBe(false);
    expect(isNewerRemoteVersion("0.5.60", "v0.5.61")).toBe(false);
  });
});

describe("prepared update reconciliation (#13562)", () => {
  it("treats a package the running build already satisfies as obsolete", () => {
    expect(isPreparedUpdateObsolete("0.5.60", "0.5.60")).toBe(true);
    expect(isPreparedUpdateObsolete("0.5.59", "v0.5.60")).toBe(true);
    expect(isPreparedUpdateObsolete("0.5.61", "0.5.60")).toBe(false);
    expect(isPreparedUpdateObsolete("", "0.5.60")).toBe(false);
    expect(isPreparedUpdateObsolete("0.5.61", "")).toBe(false);
    expect(isPreparedUpdateObsolete("0.6.60-beta.20261029.1", "0.6.60", "beta")).toBe(false);
    expect(isPreparedUpdateObsolete("0.6.60-beta.20261029.1", "0.6.60", "stable")).toBe(true);
    expect(isPreparedUpdateObsolete("0.6.60", "0.6.60-beta.20261029.1", "stable")).toBe(true);
    expect(isPreparedUpdateObsolete("0.6.61", "0.6.60-beta.20261029.1", "stable")).toBe(false);
  });
});

describe("silent update lifecycle", () => {
  it("restores the saved beta channel without opening the update center before initialization", async () => {
    const version = "0.6.65-beta.20261103.1";
    mocks.checkForUpdates.mockResolvedValue({ ...info, current_version: version, latest_version: version, channel: "beta", update_available: false });
    const updater = mount();

    // Settings are loaded asynchronously after the composable is created.
    settings.updateChannel = "beta";
    await flush();

    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.showUpdateDialog.value).toBe(false);

    await updater.initialize();
    await flush();

    // The beta-channel check runs first; because the running build is a
    // prerelease with no recorded promotion, the stable manifest is also
    // consulted for the promotion (#14739). The beta manifest answers both
    // here, so nothing is recorded.
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(mocks.checkForUpdates).toHaveBeenNthCalledWith(1, "en", "official", "beta");
    expect(mocks.checkForUpdates).toHaveBeenNthCalledWith(2, "en", "official", "stable");
    expect(updater.updateInfo.value?.update_available).toBe(false);
    expect(updater.showUpdateDialog.value).toBe(false);

    // An explicit check must still open the center, even when already up to date.
    await updater.checkUpdates();
    expect(updater.showUpdateDialog.value).toBe(true);
  });

  it("keeps an early manual download and its progress through initialization and reopening", async () => {
    settings.autoUpdateApp = false;
    const pending = deferred<typeof cache>();
    mocks.downloadUpdate.mockReturnValueOnce(pending.promise).mockRejectedValue("UPDATE_BUSY");
    const updater = mount();
    await updater.checkUpdates();
    const downloading = updater.downloadUpdateInBackground();
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledOnce());
    const progress = mocks.listen.mock.calls[0][1];
    const attemptId = mocks.downloadUpdate.mock.calls[0][2];
    progress({ payload: { downloaded: 30, total: 100, attempt_id: attemptId, version: cache.version } });

    await updater.initialize();
    updater.showUpdateDialog.value = false;
    await updater.checkUpdates();
    progress({ payload: { downloaded: 65, total: 100, attempt_id: attemptId, version: cache.version } });

    expect(updater.showUpdateDialog.value).toBe(true);
    expect(updater.isDownloadingUpdate.value).toBe(true);
    expect(updater.downloadProgress.value).toBe(65);
    const retry = { attempt: 1, limit: 2, seconds: 5 };
    progress({ payload: { downloaded: 0, total: null, attempt_id: attemptId, version: cache.version, route: { source: "cnb.cool", retry } } });
    expect(updater.downloadProgress.value).toBeNull();
    expect(updater.downloadRoute.value?.retry).toEqual(retry);
    const route = { source: "dl.dbxio.com", fallback_from: "cnb.cool", rate_limited: true, retry: null };
    progress({ payload: { downloaded: 0, total: null, attempt_id: attemptId, version: cache.version, route } });
    expect(updater.downloadRoute.value).toEqual(route);
    expect(updater.downloadProgress.value).toBeNull();
    await updater.downloadUpdateInBackground();
    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();

    pending.resolve(cache);
    await downloading;
    expect(updater.updateDownloadedVersion.value).toBe(cache.version);
    expect(updater.downloadProgress.value).toBe(100);
    expect(updater.downloadRoute.value).toBeUndefined();
    expect(updater.updateCheckFailed.value).toBe(false);
  });

  it("recovers the startup cache before an early check even when the network is offline", async () => {
    settings.autoUpdateApp = false;
    const stored = deferred<typeof cache>();
    const remote = deferred<typeof info>();
    mocks.getDownloadedUpdate.mockReturnValue(stored.promise);
    mocks.checkForUpdates.mockReturnValue(remote.promise);
    const updater = mount();

    const checking = updater.checkUpdates();
    await updater.initialize();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    stored.resolve(cache);
    await vi.waitFor(() => expect(mocks.checkForUpdates).toHaveBeenCalledOnce());
    remote.reject(new Error("offline"));
    await checking;

    expect(mocks.getDownloadedUpdate).toHaveBeenCalledOnce();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.phase.value).toBe("ready");
    expect(updater.updateDownloadedVersion.value).toBe(cache.version);
  });

  it("waits for the persisted beta channel before restoring a package on an early check", async () => {
    settingsLoad.loaded = false;
    const settingsReady = deferred<void>();
    mocks.initEditorSettings.mockReturnValue(settingsReady.promise);
    const betaCache = { ...cache, version: "1.1.0-beta.1", channel: "beta" };
    mocks.getDownloadedUpdate.mockResolvedValue(betaCache);
    mocks.checkForUpdates.mockRejectedValue(new Error("offline"));
    const updater = mount();
    const checking = updater.checkUpdates();
    const initializing = updater.initialize();
    await flush();

    expect(mocks.getDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    settings.updateChannel = "beta";
    settings.autoUpdateApp = false;
    settingsLoad.loaded = true;
    settingsReady.resolve();
    await Promise.all([checking, initializing]);

    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.checkForUpdates).toHaveBeenCalledExactlyOnceWith("en", "official", "beta");
    expect(updater.updateDownloadedVersion.value).toBe(betaCache.version);
    expect(updater.phase.value).toBe("ready");
  });

  it("preserves the cache when editor settings cannot be loaded", async () => {
    settingsLoad.loaded = false;
    mocks.initEditorSettings.mockRejectedValue(new Error("settings unavailable"));
    mocks.getDownloadedUpdate.mockResolvedValue({ ...cache, channel: "beta" });
    const updater = mount();
    await updater.checkUpdates();

    expect(mocks.getDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.updateCheckMessage.value).toContain("settings unavailable");
  });

  it("recovers an already downloaded package when the backend rejects a duplicate request", async () => {
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.checkUpdates();
    mocks.downloadUpdate.mockRejectedValueOnce("UPDATE_BUSY");
    mocks.getUpdateDownloadState.mockResolvedValueOnce({ state: "ready", update: cache });

    await updater.downloadUpdateInBackground();

    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.updateDownloadedVersion.value).toBe(cache.version);
    expect(updater.updateCheckFailed.value).toBe(false);
  });

  it.each([false, true])("observes the shared progress and adopts the result without another download (raced: %s)", async (raced) => {
    vi.useFakeTimers();
    settings.autoUpdateApp = false;
    const updater = mount();
    if (raced) await updater.checkUpdates();
    mocks.downloadUpdate.mockRejectedValueOnce("UPDATE_BUSY");
    const route = { source: "dl.dbxio.com", fallback_from: "cnb.cool", rate_limited: true, retry: null };
    const active = { state: "downloading", attempt_id: "other-window", version: cache.version, progress: { attempt_id: "other-window", version: cache.version, downloaded: 35, total: 100, route } };
    mocks.getUpdateDownloadState
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce({ ...active, progress: { ...active.progress, downloaded: 70 } })
      .mockResolvedValue({ state: "ready", update: cache });

    const observing = raced ? updater.downloadUpdateInBackground() : updater.checkUpdates();
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.isDownloadingUpdate.value).toBe(true);
    expect(updater.downloadProgress.value).toBe(35);
    expect(updater.downloadRoute.value).toEqual(route);
    expect(updater.downloadVersion.value).toBe(cache.version);
    expect(updater.updateCheckFailed.value).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(updater.downloadProgress.value).toBe(70);
    await vi.advanceTimersByTimeAsync(500);
    await observing;

    expect(updater.updateDownloadedVersion.value).toBe(cache.version);
    expect(updater.phase.value).toBe("ready");
    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(raced ? 1 : 0);
  });

  it("does not retry the originating window after another window cancels the shared download", async () => {
    vi.useFakeTimers();
    const pending = deferred<typeof cache>();
    const active = { state: "downloading" as const, attempt_id: "originating-window", version: cache.version, progress: null };
    let sharedState: typeof active | { state: "idle" } = { state: "idle" };
    mocks.downloadUpdate.mockReturnValue(pending.promise);
    mocks.getUpdateDownloadState.mockImplementation(async () => sharedState);

    const originatingUpdater = mount();
    const originatingDownload = originatingUpdater.checkUpdates({ silent: true });
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledOnce());

    sharedState = active;
    const observingUpdater = mount();
    const observingCheck = observingUpdater.checkUpdates();
    await vi.advanceTimersByTimeAsync(0);
    expect(observingUpdater.isDownloadingUpdate.value).toBe(true);

    mocks.cancelUpdateDownload.mockImplementation(async (attemptId: string) => {
      expect(attemptId).toBe(active.attempt_id);
      sharedState = { state: "idle" };
      pending.reject(new Error("Download canceled by user."));
    });
    await observingUpdater.cancelDownload();
    await vi.advanceTimersByTimeAsync(500);
    await observingCheck;
    await originatingDownload;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();
    expect(originatingUpdater.phase.value).toBe("idle");
    expect(originatingUpdater.updateCheckFailed.value).toBe(false);
  });

  it("follows a native download without relying on the release feed or prior update information", async () => {
    vi.useFakeTimers();
    settings.autoUpdateApp = false;
    mocks.checkForUpdates.mockRejectedValue(new Error("update source offline"));
    mocks.getUpdateDownloadState.mockResolvedValueOnce({ state: "downloading", attempt_id: "other-window", version: cache.version, progress: { downloaded: 42, total: 100 } }).mockResolvedValue({ state: "ready", update: cache });
    const updater = mount();
    await updater.checkUpdates();

    expect(updater.updateInfo.value).toBeNull();
    expect(updater.phase.value).toBe("downloading");
    expect(updater.downloadProgress.value).toBe(42);
    expect(updater.downloadVersion.value).toBe(cache.version);
    expect(updater.updateCheckFailed.value).toBe(false);
    await vi.advanceTimersByTimeAsync(500);

    expect(updater.phase.value).toBe("ready");
    expect(updater.updateDownloadedVersion.value).toBe(cache.version);
    expect(updater.updateInfo.value?.current_version).toBe(info.current_version);
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
  });

  it("refreshes the offer without automatically restarting a canceled shared download", async () => {
    vi.useFakeTimers();
    mocks.getUpdateDownloadState.mockResolvedValueOnce({ state: "downloading", attempt_id: "other-window", version: cache.version, progress: null }).mockResolvedValue({ state: "idle" });
    const updater = mount();
    await updater.checkUpdates();
    expect(updater.phase.value).toBe("downloading");

    await vi.advanceTimersByTimeAsync(500);

    expect(updater.phase.value).toBe("idle");
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.updateDownloaded.value).toBe(false);
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.cancelUpdateDownload).not.toHaveBeenCalled();
  });

  it("stops bounded retries when a shared download ends offline without an update offer", async () => {
    vi.useFakeTimers();
    const active = { state: "downloading", attempt_id: "other-window", version: cache.version, progress: null };
    mocks.getUpdateDownloadState.mockResolvedValueOnce(active).mockResolvedValue({ state: "idle" });
    mocks.checkForUpdates.mockRejectedValue(new Error("update source offline"));
    const updater = mount();
    await updater.initialize();
    for (let index = 0; index < 8 && updater.phase.value === "checking"; index += 1) await Promise.resolve();
    expect(updater.phase.value).toBe("downloading");

    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
    expect(updater.updateCheckFailed.value).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(300_000);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(900_000);
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(4);
  });

  it("discards a package completed during channel switching before downloading the new channel", async () => {
    settings.autoUpdateApp = false;
    const pending = deferred<typeof cache>();
    const betaCache = { ...cache, cache_id: "beta-package", version: "1.2.0-beta.1", channel: "beta" };
    mocks.downloadUpdate.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(betaCache);
    mocks.cancelUpdateDownload.mockImplementation(async () => {
      mocks.getDownloadedUpdate.mockResolvedValueOnce({ ...cache, channel: "stable" });
      pending.resolve(cache);
    });
    mocks.checkForUpdates.mockImplementation(async (_locale, _source, channel) => (channel === "beta" ? { ...info, latest_version: betaCache.version, channel: "beta" } : info));
    const updater = mount();
    await updater.checkUpdates();
    const download = updater.downloadUpdateInBackground();
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledOnce());

    const switchChannel = updater.changeUpdateChannel("beta");
    await vi.waitFor(() => expect(mocks.cancelUpdateDownload).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith(cache.cache_id));
    await switchChannel;
    await download;
    await updater.checkUpdates();
    await updater.downloadUpdateInBackground();

    expect(mocks.downloadUpdate).toHaveBeenLastCalledWith("official", betaCache.version, expect.any(String), "Changes", "beta");
    expect(updater.updateDownloadedVersion.value).toBe(betaCache.version);
  });

  it("keeps automatic retries in check-only mode after a shared cancellation", async () => {
    vi.useFakeTimers();
    const active = { state: "downloading", attempt_id: "other-window", version: cache.version, progress: null };
    mocks.getUpdateDownloadState.mockResolvedValueOnce(active).mockResolvedValue({ state: "idle" });
    mocks.checkForUpdates.mockRejectedValueOnce(new Error("temporary feed failure")).mockResolvedValue(info);
    const updater = mount();
    await updater.initialize();
    for (let index = 0; index < 8 && updater.phase.value === "checking"; index += 1) await Promise.resolve();
    expect(updater.phase.value).toBe("downloading");

    await vi.advanceTimersByTimeAsync(500);
    expect(updater.updateCheckMessage.value).toContain("temporary feed failure");
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.updateDownloaded.value).toBe(false);
  });

  it("cancels the observed attempt only when the user explicitly cancels", async () => {
    vi.useFakeTimers();
    settings.autoUpdateApp = false;
    const active = { state: "downloading", attempt_id: "other-window", version: cache.version, progress: null };
    mocks.getUpdateDownloadState.mockResolvedValue(active);
    const updater = mount();
    await updater.checkUpdates();
    mocks.cancelUpdateDownload.mockImplementation(async () => {
      mocks.getUpdateDownloadState.mockResolvedValue({ state: "idle" });
    });
    await updater.changeUpdateDownloadSource("cnb");
    expect(updater.isDownloadingUpdate.value).toBe(false);
    expect(mocks.cancelUpdateDownload).toHaveBeenCalledExactlyOnceWith(active.attempt_id);
  });

  it("cancels an observed attempt before ignoring its version", async () => {
    vi.useFakeTimers();
    const active = { state: "downloading", attempt_id: "other-window", version: cache.version, progress: null };
    mocks.getUpdateDownloadState.mockResolvedValue(active);
    const updater = mount();
    await updater.checkUpdates();
    await Promise.resolve();
    updater.updateInfo.value = info;
    mocks.cancelUpdateDownload.mockImplementation(async () => {
      mocks.getUpdateDownloadState.mockResolvedValue({ state: "idle" });
    });
    await updater.ignoreCurrentVersion();

    expect(mocks.cancelUpdateDownload).toHaveBeenCalledExactlyOnceWith(active.attempt_id);
    expect(mocks.persist).toHaveBeenCalledWith({ ignoredUpdateVersion: info.latest_version });
    expect(updater.isDownloadingUpdate.value).toBe(false);
  });

  it.each([
    { ...cache, version: "1.0.5" },
    { ...cache, channel: "beta" },
  ])("does not adopt a busy updater's older package or a package from another channel", async (otherCache) => {
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.checkUpdates();
    mocks.downloadUpdate.mockRejectedValueOnce("UPDATE_BUSY");
    mocks.getUpdateDownloadState.mockResolvedValueOnce({ state: "ready", update: otherCache });

    await updater.downloadUpdateInBackground();

    expect(updater.updateDownloaded.value).toBe(false);
    expect(updater.updateInfo.value?.latest_version).toBe(info.latest_version);
    expect(updater.updateCheckFailed.value).toBe(true);
  });

  it("discards the promoted stable cache when its beta binary is already running", async () => {
    mocks.getAppVersion.mockResolvedValue("1.1.0-beta.20261029.1");
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    mocks.checkForUpdates.mockResolvedValue({ ...info, current_version: "1.1.0-beta.20261029.1", channel: "stable", update_available: false });
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith(cache.cache_id);
    expect(updater.updateDownloaded.value).toBe(false);
    expect(updater.hasUpdateAvailable.value).toBe(false);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
  });

  it("does not check or download updates when disabled for an isolated dev client", async () => {
    vi.stubEnv("VITE_DBX_DISABLE_UPDATER", "1");
    const updater = mount();
    await updater.initialize();
    await flush();
    await updater.checkUpdates();
    await updater.downloadUpdateInBackground();
    await updater.installDownloadedUpdate();

    expect(mocks.getDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
  });

  it("checks and shows a badge without downloading when automatic downloads are disabled", async () => {
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalled();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.showUpdateDialog.value).toBe(false);
    await updater.checkUpdates();
    expect(updater.showUpdateDialog.value).toBe(true);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    await updater.downloadUpdateInBackground();
    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.updateDownloaded.value).toBe(true);
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
  });
  it("surfaces a newer release instead of a stale package with automatic downloads disabled", async () => {
    settings.autoUpdateApp = false;
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    mocks.checkForUpdates.mockResolvedValue({ ...info, latest_version: "1.2.0", release_name: "v1.2.0" });
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(updater.updateInfo.value?.latest_version).toBe("1.2.0");
    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith(cache.cache_id);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.updateDownloaded.value).toBe(false);
    expect(updater.hasUpdateAvailable.value).toBe(true);
    await updater.installDownloadedUpdate();
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
    mocks.downloadUpdate.mockResolvedValue({ ...cache, version: "1.2.0" });
    await updater.downloadUpdateInBackground();
    expect(mocks.downloadUpdate).toHaveBeenCalledWith("official", "1.2.0", expect.any(String), "Changes", "stable");
    expect(updater.updateDownloaded.value).toBe(true);
  });
  it("preserves a prepared package with automatic downloads disabled", async () => {
    settings.autoUpdateApp = false;
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.updateInfo.value?.latest_version).toBe(cache.version);
    expect(updater.hasUpdateAvailable.value).toBe(true);
    await updater.installDownloadedUpdate();
    expect(mocks.installDownloadedUpdate).toHaveBeenCalledWith(cache.cache_id, cache.version);
  });
  it("starts a silent download when the preference is enabled", async () => {
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.initialize();
    await flush();
    settings.autoUpdateApp = true;
    await vi.waitFor(() => expect(updater.updateDownloaded.value).toBe(true));
    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.showUpdateDialog.value).toBe(false);
  });
  it("cancels an automatic download when the preference is disabled", async () => {
    const pending = deferred<typeof cache>();
    mocks.downloadUpdate.mockReturnValue(pending.promise);
    mocks.cancelUpdateDownload.mockImplementation(async () => pending.reject(new Error("cancelled")));
    const updater = mount();
    const checking = updater.checkUpdates({ silent: true });
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledOnce());
    settings.autoUpdateApp = false;
    await vi.waitFor(() => expect(updater.phase.value).toBe("idle"));
    await checking;
    expect(mocks.cancelUpdateDownload).toHaveBeenCalledOnce();
    expect(updater.hasUpdateAvailable.value).toBe(true);
  });
  it("does not cancel a manually started background download when the preference changes", async () => {
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.checkUpdates();
    const pending = deferred<typeof cache>();
    mocks.downloadUpdate.mockReturnValue(pending.promise);
    const downloading = updater.downloadUpdateInBackground();
    await flush();
    settings.autoUpdateApp = true;
    await nextTick();
    settings.autoUpdateApp = false;
    await flush();
    expect(mocks.cancelUpdateDownload).not.toHaveBeenCalled();
    updater.showUpdateDialog.value = false;
    pending.resolve(cache);
    await downloading;
    expect(updater.updateDownloaded.value).toBe(true);
  });
  it("automatically downloads without surfacing or installing, even while idle", async () => {
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    expect(mocks.downloadUpdate).toHaveBeenCalledWith("official", "1.1.0", expect.any(String), "Changes", "stable");
    expect(updater.phase.value).toBe("ready");
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.showUpdateDialog.value).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.relaunchApp).not.toHaveBeenCalled();
  });
  it("keeps the cloud icon available while downloading, and closing does not cancel", async () => {
    const pending = deferred<typeof cache>();
    mocks.downloadUpdate.mockReturnValue(pending.promise);
    const updater = mount();
    const checking = updater.checkUpdates();
    await flush();
    expect(updater.hasUpdateAvailable.value).toBe(true);
    updater.showUpdateDialog.value = false;
    pending.resolve(cache);
    await checking;
    expect(updater.updateDownloaded.value).toBe(true);
    expect(mocks.cancelUpdateDownload).not.toHaveBeenCalled();
  });
  it("restores offline and one click saves before installing and restarting without downloading", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const release = vi.fn();
    const prepare = vi.fn(async () => release);
    const updater = mount({ prepareForUpdate: prepare });
    await updater.initialize();
    await updater.installDownloadedUpdate();
    // Only the startup recheck runs (same latest version keeps the cache); installing never needs fresh metadata or a re-download.
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.installDownloadedUpdate).toHaveBeenCalledWith("cached", "1.1.0");
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(mocks.installDownloadedUpdate.mock.invocationCallOrder[0]);
    expect(mocks.installDownloadedUpdate.mock.invocationCallOrder[0]).toBeLessThan(mocks.relaunchApp.mock.invocationCallOrder[0]);
    expect(release).not.toHaveBeenCalled();
  });
  it("preparation failure retains the package and repeated clicks cannot bypass preparation", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const pending = deferred<() => void>();
    const updater = mount({ prepareForUpdate: () => pending.promise });
    await updater.checkUpdates({ silent: true });
    const install = updater.installDownloadedUpdate();
    await updater.installDownloadedUpdate();
    pending.reject(new Error("unsaved grid"));
    await install;
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
    expect(updater.phase.value).toBe("ready");
    expect(updater.updateCheckMessage.value).toContain("unsaved grid");
  });
  it("blocks installation for active work but never blocks automatic download", async () => {
    const updater = mount({ getActiveTaskCount: () => 2 });
    await updater.checkUpdates({ silent: true });
    expect(updater.updateDownloaded.value).toBe(true);
    await updater.installDownloadedUpdate();
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
  });
  it("retries only restart after relaunch fails", async () => {
    mocks.relaunchApp.mockRejectedValueOnce(new Error("restart failed"));
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await updater.installDownloadedUpdate();
    await updater.restartApp();
    expect(mocks.installDownloadedUpdate).toHaveBeenCalledOnce();
    expect(mocks.relaunchApp).toHaveBeenCalledTimes(2);
  });
  it("persists ignore before deleting a ready cache", async () => {
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await updater.ignoreCurrentVersion();
    expect(mocks.persist).toHaveBeenCalledWith({ ignoredUpdateVersion: "1.1.0" });
    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith("cached");
    expect(updater.updateDownloaded.value).toBe(false);
  });
  it("deletes a shared ready cache when this window has not adopted it", async () => {
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    mocks.getDownloadedUpdate.mockResolvedValueOnce(cache);

    await updater.ignoreCurrentVersion();

    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith("cached");
    expect(updater.updateDownloaded.value).toBe(false);
  });
  it("keeps ready cache if ignoring cannot persist", async () => {
    mocks.persist.mockRejectedValue(new Error("disk full"));
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await updater.ignoreCurrentVersion();
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(updater.updateDownloaded.value).toBe(true);
  });
  it("keeps a ready update available when automatic app updates are disabled", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const updater = mount();
    await updater.initialize();
    settings.autoUpdateApp = false;
    await flush();
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.updateDownloaded.value).toBe(true);
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
  });
  it("shows a remote app update without downloading it when automatic app updates are disabled", async () => {
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.updateDownloaded.value).toBe(false);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
  });
  it("ignores progress belonging to another version or download attempt", async () => {
    const pending = deferred<typeof cache>();
    mocks.downloadUpdate.mockReturnValue(pending.promise);
    const updater = mount();
    const checking = updater.checkUpdates({ silent: true });
    await vi.waitFor(() => expect(mocks.listen).toHaveBeenCalled());
    const callback = mocks.listen.mock.calls[0][1];
    const attempt = mocks.downloadUpdate.mock.calls[0][2];
    callback({ payload: { downloaded: 90, total: 100, attempt_id: "old", version: "1.1.0" } });
    expect(updater.downloadProgress.value).toBeNull();
    callback({ payload: { downloaded: 30, total: 100, attempt_id: attempt, version: "1.1.0" } });
    expect(updater.downloadProgress.value).toBe(30);
    pending.resolve(cache);
    await checking;
  });
  it("silently backs off after failed downloads at 1, 5 and 15 minutes", async () => {
    vi.useFakeTimers();
    mocks.downloadUpdate.mockRejectedValue(new Error("network down"));
    const updater = mount();
    await updater.initialize();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1);
    for (const [index, delay] of [60_000, 300_000, 900_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay);
      expect(mocks.downloadUpdate).toHaveBeenCalledTimes(index + 2);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(4);
    expect(updater.showUpdateDialog.value).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
  it("changing source keeps an already prepared package", async () => {
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await updater.changeUpdateDownloadSource("cnb");
    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
  });
  it("rechecks immediately when the persisted update channel changes", async () => {
    mocks.checkForUpdates.mockResolvedValue({ ...info, update_available: false });
    const updater = mount();
    await updater.initialize();
    mocks.checkForUpdates.mockClear();

    settings.updateChannel = "beta";
    await vi.waitFor(() => expect(mocks.checkForUpdates).toHaveBeenCalled());

    expect(mocks.checkForUpdates).toHaveBeenLastCalledWith("en", "official", "beta");
  });
  it("discards a cached update from another channel before checking", async () => {
    mocks.checkForUpdates.mockResolvedValue({ ...info, update_available: false });
    mocks.getDownloadedUpdate.mockResolvedValue({ ...cache, channel: "beta" });
    const updater = mount();
    await updater.initialize();

    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith(cache.cache_id);
    expect(updater.updateDownloaded.value).toBe(false);
  });
  it("reconciles a download that commits just before cancellation without installing it", async () => {
    const pending = deferred<typeof cache>();
    mocks.downloadUpdate.mockReturnValue(pending.promise);
    mocks.cancelUpdateDownload.mockImplementation(async () => {
      mocks.getDownloadedUpdate.mockResolvedValue(cache);
      pending.resolve(cache);
    });
    const updater = mount();
    const check = updater.checkUpdates({ silent: true });
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalled());
    await updater.cancelDownload();
    await check;
    expect(updater.updateDownloaded.value).toBe(true);
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
  });
  it("does not resurrect a logically ignored package if removing its files fails", async () => {
    mocks.discardDownloadedUpdate.mockRejectedValue(new Error("file busy"));
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await updater.ignoreCurrentVersion();
    expect(settings.ignoredUpdateVersion).toBe("1.1.0");
    expect(updater.updateDownloaded.value).toBe(false);
    expect(updater.hasUpdateAvailable.value).toBe(false);
    expect(updater.updateCheckMessage.value).toContain("file busy");
  });
  it("clears a corrupt installation cache so download can be retried", async () => {
    mocks.installDownloadedUpdate.mockRejectedValue(new Error("signature invalid"));
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await updater.installDownloadedUpdate();
    expect(updater.phase.value).toBe("idle");
    expect(updater.updateDownloaded.value).toBe(false);
    expect(mocks.relaunchApp).not.toHaveBeenCalled();
  });

  it("holds the preparation barrier through install and releases it only on failure", async () => {
    const release = vi.fn();
    mocks.installDownloadedUpdate.mockRejectedValue(new Error("installer failed"));
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const updater = mount({ prepareForUpdate: async () => release });
    await updater.checkUpdates({ silent: true });
    await updater.installDownloadedUpdate();
    expect(release).toHaveBeenCalledOnce();
    expect(updater.updateDownloaded.value).toBe(true);
  });
  it("checks fresh metadata immediately once when the downloaded version changes", async () => {
    mocks.downloadUpdate.mockRejectedValueOnce(new Error("Update version changed; check for updates again."));
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledTimes(2));
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(updater.updateDownloaded.value).toBe(true);
  });

  it("cannot install or switch sources while an ignore setting is being persisted", async () => {
    const persist = deferred<void>();
    mocks.persist.mockReturnValue(persist.promise);
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    const ignoring = updater.ignoreCurrentVersion();
    await updater.installDownloadedUpdate();
    await updater.changeUpdateDownloadSource("cnb");
    await updater.checkUpdates({ silent: true });
    await updater.downloadUpdateInBackground();
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.persist).toHaveBeenCalledTimes(1);
    persist.resolve();
    await ignoring;
    expect(updater.updateDownloaded.value).toBe(false);
  });

  it("resumes after automatic app updates are reenabled while cancellation is pending", async () => {
    const pendingDownload = deferred<typeof cache>();
    const pendingCancel = deferred<void>();
    mocks.downloadUpdate.mockReturnValueOnce(pendingDownload.promise);
    mocks.cancelUpdateDownload.mockReturnValue(pendingCancel.promise);
    const updater = mount();
    await updater.initialize();
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledTimes(1));
    settings.autoUpdateApp = false;
    await nextTick();
    settings.autoUpdateApp = true;
    await nextTick();
    pendingDownload.reject(new Error("cancelled"));
    pendingCancel.resolve();
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalledTimes(2));
    expect(updater.updateDownloaded.value).toBe(true);
  });

  it("replaces a downloaded update when a newer version is released", async () => {
    const newer = { ...info, latest_version: "1.2.0", release_name: "v1.2.0" };
    const replacement = { ...cache, version: "1.2.0" };
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    mocks.checkForUpdates.mockResolvedValue(newer);
    mocks.downloadUpdate.mockResolvedValue(replacement);
    const updater = mount();
    await updater.initialize();
    await vi.waitFor(() => expect(mocks.downloadUpdate).toHaveBeenCalled());
    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith("cached");
    expect(mocks.downloadUpdate).toHaveBeenCalledWith("official", "1.2.0", expect.any(String), "Changes", "stable");
    expect(updater.updateDownloaded.value).toBe(true);
    expect(updater.updateInfo.value?.latest_version).toBe("1.2.0");
    expect(updater.phase.value).toBe("ready");
  });

  it("keeps a downloaded update when the released version is not newer", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    mocks.checkForUpdates.mockResolvedValue({ ...info, latest_version: "1.1.0" });
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalled();
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.phase.value).toBe("ready");
    expect(updater.updateDownloaded.value).toBe(true);
  });

  it("keeps a downloaded update when the remote reports an older version", async () => {
    const updater = mount();
    await updater.checkUpdates({ silent: true });
    expect(updater.updateDownloaded.value).toBe(true);
    mocks.checkForUpdates.mockResolvedValue({ ...info, latest_version: "1.0.5" });
    await updater.checkUpdates({ silent: true });
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.downloadUpdate).toHaveBeenCalledOnce();
    expect(updater.phase.value).toBe("ready");
  });

  it("discards a prepared package the running build already satisfies", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    mocks.getAppVersion.mockResolvedValue("1.1.0");
    mocks.checkForUpdates.mockResolvedValue({ ...info, current_version: "1.1.0", latest_version: "1.1.0", update_available: false });
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith("cached");
    expect(updater.updateDownloaded.value).toBe(false);
    expect(updater.hasUpdateAvailable.value).toBe(false);
    expect(updater.updateInfo.value?.update_available).toBe(false);
    expect(updater.phase.value).toBe("idle");
  });

  it("keeps a prepared package installable when the remote stops advertising it", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue({ ...cache, version: "1.2.0" });
    mocks.checkForUpdates.mockResolvedValue({ ...info, latest_version: "1.1.0", update_available: false });
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(updater.updateDownloaded.value).toBe(true);
    expect(updater.updateDownloadedVersion.value).toBe("1.2.0");
    expect(updater.updateInfo.value?.latest_version).toBe("1.1.0");
    expect(updater.phase.value).toBe("ready");
  });

  it("does not disturb an installation that starts while a recheck is in flight", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const gate = deferred<typeof info>();
    mocks.checkForUpdates.mockReturnValue(gate.promise);
    const release = vi.fn();
    const updater = mount({ prepareForUpdate: async () => release });
    await updater.initialize();
    await updater.installDownloadedUpdate();
    gate.resolve(info);
    await flush();
    expect(updater.phase.value).toBe("restart");
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
  });

  it("keeps the ready package when discarding a superseded update fails", async () => {
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    mocks.checkForUpdates.mockResolvedValue({ ...info, latest_version: "1.2.0" });
    mocks.discardDownloadedUpdate.mockRejectedValue(new Error("file busy"));
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.updateDownloaded.value).toBe(true);
    expect(updater.updateCheckMessage.value).toContain("file busy");
  });
});

describe("toolbar update entry visibility (#11041)", () => {
  it("does not start an automatic download when a silent check completes after the entry is hidden", async () => {
    const pendingCheck = deferred<typeof info>();
    mocks.checkForUpdates.mockReturnValue(pendingCheck.promise);
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();

    settings.toolbarItems.checkUpdates = false;
    await flush();
    pendingCheck.resolve(info);
    await flush();

    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(updater.hasUpdateAvailable.value).toBe(false);
  });

  it("skips silent checks while the toolbar update entry is hidden", async () => {
    settings.toolbarItems.checkUpdates = false;
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.showUpdateDialog.value).toBe(false);
  });

  it("keeps the explicit check-for-updates action working while the entry is hidden", async () => {
    settings.toolbarItems.checkUpdates = false;
    const updater = mount();
    await updater.initialize();
    await flush();
    await updater.checkUpdates();
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
    expect(updater.showUpdateDialog.value).toBe(true);
  });

  it("runs a manual check without opening the dialog while the entry is hidden (#16430)", async () => {
    settings.toolbarItems.checkUpdates = false;
    settings.autoUpdateApp = false;
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();

    await updater.checkUpdates({ openDialog: false });

    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
    expect(updater.showUpdateDialog.value).toBe(false);
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.updateInfo.value?.latest_version).toBe(info.latest_version);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
  });

  it("does not cancel an explicit non-dialog check if the entry is hidden mid-flight (#16430)", async () => {
    settings.autoUpdateApp = false;
    const pendingCheck = deferred<typeof info>();
    mocks.checkForUpdates.mockReturnValue(pendingCheck.promise);
    const updater = mount();

    const check = updater.checkUpdates({ openDialog: false });
    await vi.waitFor(() => expect(mocks.checkForUpdates).toHaveBeenCalledOnce());

    settings.toolbarItems.checkUpdates = false;
    await flush();
    pendingCheck.resolve(info);
    await check;

    expect(updater.showUpdateDialog.value).toBe(false);
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.updateInfo.value?.latest_version).toBe(info.latest_version);
  });

  it("resolves dialog opening independently from background silent suppression", () => {
    expect(shouldOpenUpdateDialog()).toBe(true);
    expect(shouldOpenUpdateDialog({})).toBe(true);
    expect(shouldOpenUpdateDialog({ silent: true })).toBe(false);
    expect(shouldOpenUpdateDialog({ openDialog: false })).toBe(false);
    expect(shouldOpenUpdateDialog({ silent: true, openDialog: true })).toBe(true);
  });

  it("resumes silent checks when the entry is shown again", async () => {
    settings.toolbarItems.checkUpdates = false;
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).not.toHaveBeenCalled();
    settings.toolbarItems.checkUpdates = true;
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
  });

  it("stops an in-flight automatic download when the entry is hidden mid-session", async () => {
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalledOnce();
    let releaseDownload!: (value: typeof cache) => void;
    mocks.downloadUpdate.mockReturnValue(new Promise<typeof cache>((resolve) => (releaseDownload = resolve)));
    const background = updater.downloadUpdateInBackground(true);
    settings.toolbarItems.checkUpdates = false;
    await flush();
    expect(mocks.cancelUpdateDownload).toHaveBeenCalled();
    releaseDownload(cache);
    await background;
  });
});

describe("ignoring a version (#13626)", () => {
  it("stops the update dialog from offering the ignored release", async () => {
    const updater = mount();
    await updater.initialize();
    await flush();
    expect(updater.updateInfo.value?.update_available).toBe(true);

    await updater.ignoreCurrentVersion();
    await flush();

    expect(mocks.persist).toHaveBeenCalledWith({ ignoredUpdateVersion: "1.1.0" });
    expect(updater.hasUpdateAvailable.value).toBe(false);
    expect(updater.visibleUpdateInfo.value?.update_available).toBe(false);
  });

  it("keeps a newer release visible after an older one was ignored", async () => {
    settings.ignoredUpdateVersion = "1.0.5";
    mocks.checkForUpdates.mockResolvedValue({ ...info, latest_version: "1.1.0" });
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.visibleUpdateInfo.value?.update_available).toBe(true);
  });

  it("discards an ignored cached package at startup and keeps the dialog quiet", async () => {
    settings.ignoredUpdateVersion = "1.1.0";
    mocks.getDownloadedUpdate.mockResolvedValue(cache);
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(mocks.discardDownloadedUpdate).toHaveBeenCalledWith("cached");
    expect(updater.visibleUpdateInfo.value?.update_available).toBe(false);
  });

  it("keeps a prepared package visible even when its version is ignored", () => {
    expect(effectiveUpdateInfo(info, "1.1.0", true)).toBe(info);
    expect(effectiveUpdateInfo(info, "1.1.0", false)).toEqual({ ...info, update_available: false });
    expect(effectiveUpdateInfo(info, "1.0.5", false)).toBe(info);
    expect(effectiveUpdateInfo(null, "1.1.0", false)).toBeNull();
  });

  it("reports the ignored version instead of claiming the app is up to date", async () => {
    settings.ignoredUpdateVersion = "1.1.0";
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(updater.ignoredReleaseVersion.value).toBe("1.1.0");
    expect(updater.visibleUpdateInfo.value?.update_available).toBe(false);
  });

  it("offers the release again once the ignore is undone", async () => {
    settings.ignoredUpdateVersion = "1.1.0";
    const updater = mount();
    await updater.initialize();
    await flush();
    mocks.checkForUpdates.mockClear();

    await updater.restoreIgnoredVersion();
    await flush();

    expect(mocks.persist).toHaveBeenCalledWith({ ignoredUpdateVersion: "" });
    // The guard must be released before the re-check, otherwise checkUpdates() returns early
    // and the dialog keeps a stale snapshot.
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater.ignoredReleaseVersion.value).toBe("");
    expect(updater.hasUpdateAvailable.value).toBe(true);
    expect(updater.visibleUpdateInfo.value?.update_available).toBe(true);
  });

  it("does not report an ignored version when no release is being offered", async () => {
    // The user ignored 1.1.0 and then upgraded to it; the backend now says up to date.
    settings.ignoredUpdateVersion = "1.1.0";
    mocks.checkForUpdates.mockResolvedValue({ ...info, current_version: "1.1.0", update_available: false });
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(updater.updateInfo.value?.update_available).toBe(false);
    expect(updater.ignoredReleaseVersion.value).toBe("");
  });

  it("clears the reported ignored version when a newer release is published", async () => {
    settings.ignoredUpdateVersion = "1.0.5";
    const updater = mount();
    await updater.initialize();
    await flush();

    expect(updater.ignoredReleaseVersion.value).toBe("");
  });
});

describe("promoted build recognition on the beta channel (#14739)", () => {
  // A beta build promoted to stable is not rebuilt: the binary keeps its beta
  // version, and only the stable manifest names the promotion. A user on the
  // beta channel who installs the stable build by hand would otherwise keep
  // seeing the beta version forever, because their checks only ever read the
  // beta manifest, which carries no promoted_from.
  function channelManifests(build: string, stableVersion: string) {
    const beta = { ...info, current_version: build, latest_version: build, channel: "beta" as const, update_available: false, promoted_from: undefined };
    const stable = { ...info, current_version: build, latest_version: stableVersion, channel: "stable" as const, update_available: false, promoted_from: build };
    return { beta, stable };
  }

  it("consults the stable manifest when a beta-channel check runs a prerelease build", async () => {
    const build = "0.6.69-beta.20261110.1";
    const { beta, stable } = channelManifests(build, "0.6.69");
    settings.updateChannel = "beta";
    mocks.checkForUpdates.mockImplementation(async (_locale: string, _source: string, channel: string) => (channel === "stable" ? stable : beta));
    const updater = mount();
    await updater.checkUpdates();
    await flush();

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(mocks.checkForUpdates).toHaveBeenNthCalledWith(1, "en", "official", "beta");
    expect(mocks.checkForUpdates).toHaveBeenNthCalledWith(2, "en", "official", "stable");
    expect(updater.updateInfo.value?.channel).toBe("beta");
    expect(displayAppVersion(build)).toBe("0.6.69");
  });

  it("does not consult the stable manifest twice on the stable channel", async () => {
    const build = "0.6.69-beta.20261110.2";
    const { stable } = channelManifests(build, "0.6.69");
    settings.updateChannel = "stable";
    mocks.checkForUpdates.mockResolvedValue(stable);
    const updater = mount();
    await updater.checkUpdates();
    await flush();

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(mocks.checkForUpdates).toHaveBeenCalledWith("en", "official", "stable");
    expect(displayAppVersion(build)).toBe("0.6.69");
  });

  it("does not consult the stable manifest when the running build is not a prerelease", async () => {
    const build = "0.6.69";
    const beta = { ...info, current_version: build, latest_version: build, channel: "beta" as const, update_available: false };
    settings.updateChannel = "beta";
    mocks.checkForUpdates.mockResolvedValue(beta);
    const updater = mount();
    await updater.checkUpdates();
    await flush();

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(displayAppVersion(build)).toBe("0.6.69");
  });

  it("does not consult the stable manifest again once the promotion is recorded", async () => {
    const build = "0.6.69-beta.20261110.3";
    const { beta, stable } = channelManifests(build, "0.6.69");
    settings.updateChannel = "beta";
    mocks.checkForUpdates.mockImplementation(async (_locale: string, _source: string, channel: string) => (channel === "stable" ? stable : beta));
    const updater = mount();
    await updater.checkUpdates();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(displayAppVersion(build)).toBe("0.6.69");

    mocks.checkForUpdates.mockClear();
    await updater.checkUpdates();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(mocks.checkForUpdates).toHaveBeenCalledWith("en", "official", "beta");
  });

  it("keeps the channel check result when the stable lookup fails", async () => {
    const build = "0.6.69-beta.20261110.4";
    const { beta } = channelManifests(build, "0.6.69");
    settings.updateChannel = "beta";
    mocks.checkForUpdates.mockImplementation(async (_locale: string, _source: string, channel: string) => {
      if (channel === "stable") throw new Error("offline");
      return beta;
    });
    const updater = mount();
    await updater.checkUpdates();
    await flush();

    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(updater.updateInfo.value?.current_version).toBe(build);
    expect(updater.updateCheckFailed.value).toBe(false);
    expect(displayAppVersion(build)).toBe(build);
  });

  it("ignores a check disposed while its stable promotion lookup is pending", async () => {
    const build = "0.6.69-beta.20261110.9";
    const { beta, stable } = channelManifests(build, "0.6.69");
    const pendingStable = deferred<typeof stable>();
    settings.updateChannel = "beta";
    mocks.checkForUpdates.mockImplementation(async (_locale: string, _source: string, channel: string) => (channel === "stable" ? pendingStable.promise : beta));
    const updater = mount();
    const check = updater.checkUpdates();
    await flush();
    expect(mocks.checkForUpdates).toHaveBeenCalledTimes(2);
    updater.dispose();
    await flush();
    const message = updater.updateCheckMessage.value;

    pendingStable.resolve(stable);
    await check;

    expect(updater.updateCheckMessage.value).toBe(message);
    expect(mocks.downloadUpdate).not.toHaveBeenCalled();
    expect(mocks.discardDownloadedUpdate).not.toHaveBeenCalled();
  });
});

describe("app update status reporting (#16630)", () => {
  it("ranks the reported beta build below the releases the changelog lists", () => {
    // 报者环境：DBX 0.6.77-beta.20261129.1，更新日志已列出 0.6.78。比较本身必须认为有新版本。
    expect(isNewerRemoteVersion("0.6.78", "0.6.77-beta.20261129.1")).toBe(true);
    expect(isNewerRemoteVersion("0.6.77", "0.6.77-beta.20261129.1")).toBe(true);
    expect(isNewerRemoteVersion("0.6.79-beta.20261208.1", "0.6.77-beta.20261129.1")).toBe(true);
    // 相同版本、更高版本、预发布后缀差异
    expect(isNewerRemoteVersion("0.6.77-beta.20261129.1", "0.6.77-beta.20261129.1")).toBe(false);
    expect(isNewerRemoteVersion("0.6.77-beta.20261129.1", "0.6.77-beta.20261130.1")).toBe(false);
    expect(isNewerRemoteVersion("0.6.78", "0.6.78-beta.20261129.1")).toBe(true);
    expect(isNewerRemoteVersion("0.6.77-beta.20261130.1", "0.6.78")).toBe(false);
    // issue 正文里的无点号写法同样按预发布标识符排序
    expect(isNewerRemoteVersion("0.6.78", "0.6.77-beta.202611291")).toBe(true);
    // v 前缀、空白与畸形字符串不得抛异常
    expect(isNewerRemoteVersion("v0.6.78", "0.6.77-beta.20261129.1")).toBe(true);
    expect(() => isNewerRemoteVersion("", "")).not.toThrow();
    expect(() => isNewerRemoteVersion("  ", "0.6.77-beta.20261129.1")).not.toThrow();
    expect(() => isNewerRemoteVersion("not-a-version", "0.6.*")).not.toThrow();
  });

  it("only claims up to date after a finished comparison", () => {
    // 没有结果（从未检查、结果丢失）与检查失败都不算“已是最新”。
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: false, hasCheckResult: false })).toBe("unchecked");
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: true, hasCheckResult: false })).toBe("failed");
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: true, hasCheckResult: false })).not.toBe("upToDate");
    // 只有比较完成且没有更新的版本时才是 upToDate。
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: false, hasCheckResult: true, latestVersion: "0.6.77" })).toBe("upToDate");
    expect(deriveAppUpdateStatus({ updateAvailable: true, checkFailed: false, hasCheckResult: true, latestVersion: "0.6.78" })).toBe("available");
  });

  it("reports an ignored release as ignored instead of up to date", () => {
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: false, hasCheckResult: true, latestVersion: "0.6.78", ignoredVersion: "0.6.78" })).toBe("ignored");
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: false, hasCheckResult: true, latestVersion: "v0.6.78", ignoredVersion: "0.6.78" })).toBe("ignored");
    // 忽略的是更高的版本时，当前检查结果仍按比较结果呈现。
    expect(deriveAppUpdateStatus({ updateAvailable: false, checkFailed: false, hasCheckResult: true, latestVersion: "0.6.77", ignoredVersion: "0.6.79" })).toBe("upToDate");
  });

  it("shares the failure text of a failed check with the settings surfaces", async () => {
    mocks.checkForUpdates.mockRejectedValue(new Error("offline"));
    const updater = mount();
    await updater.checkUpdates({ silent: true });

    expect(updater.updateCheckFailed.value).toBe(true);
    expect(appUpdateCheckError.value).not.toBe("");

    mocks.checkForUpdates.mockResolvedValue({ ...info, update_available: false, latest_version: "1.0.0" });
    await updater.checkUpdates({ silent: true });

    expect(appUpdateCheckError.value).toBe("");
  });
});
