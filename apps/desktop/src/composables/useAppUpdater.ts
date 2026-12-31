import { computed, ref, watch, onScopeDispose } from "vue";
import { useI18n } from "vue-i18n";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import * as api from "@/lib/backend/api";
import { useSettingsStore } from "@/stores/settingsStore";
import type { UpdateChannel as SettingsUpdateChannel, UpdateDownloadSource as SettingsUpdateDownloadSource } from "@/stores/settingsStore";
import type { UpdateDownloadProgress, UpdateDownloadState, UpdateInstallSource } from "@/lib/backend/tauri";
import { currentLocale } from "@/i18n";
import { normalizeUpdateDownloadSource } from "@/lib/updates/downloadSource";
import { shouldBlockAppUpdate } from "@/lib/app/appUpdateTaskGuard";
import { isUpdatePreparationError, UpdatePreparationError } from "@/lib/app/updatePreparation";
import { displayAppVersion, isPrereleaseBuild, isPromotedBuild, recordPromotedBuild } from "@/lib/app/promotedBuild";
import { uuid } from "@/lib/common/utils";
import { isUpdatePreviewMockEnabled, previewAppUpdateInfo } from "@/lib/updates/updatePreviewMock";

type RunningUpdateDownload = Extract<UpdateDownloadState, { state: "downloading" }>;
const UPDATE_DOWNLOAD_POLL_MS = 500;

function updateProgressPercent(progress: UpdateDownloadProgress | null): number | null {
  return progress?.total && progress.total > 0 ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100)) : null;
}

function isDownloadCancellationError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower === "canceled" || lower === "cancelled" || lower.includes("download canceled") || lower.includes("download cancelled");
}

interface UseAppUpdaterOptions {
  getActiveTaskCount?: () => number;
  prepareForUpdate?: () => Promise<() => void>;
}

export interface CheckUpdatesOptions {
  /** Background/automatic check (startup, hourly, retry, watch); skipped when the toolbar update entry is hidden. */
  silent?: boolean;
  /** Whether to open the update center dialog when starting this check. Defaults to `!silent`. */
  openDialog?: boolean;
  downloadAutomatically?: boolean;
}

export function shouldOpenUpdateDialog(options: Pick<CheckUpdatesOptions, "silent" | "openDialog"> = {}) {
  return options.openDialog ?? options.silent !== true;
}

export function canDownloadAndInstallUpdate(info: api.UpdateInfo | null, isDesktop: boolean) {
  return isDesktop && info?.install_source === "native" && info.update_available === true && info.manual_update_only !== true;
}

interface ParsedUpdateVersion {
  core: [string, string, string];
  prerelease: string[];
}

function normalizeUpdateVersion(version: string): string {
  return version.trim().replace(/^[vV]/, "");
}

function parseUpdateVersion(version: string): ParsedUpdateVersion | null {
  const match = normalizeUpdateVersion(version).match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  return {
    core: [match[1], match[2], match[3]],
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareNumericVersionIdentifier(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

function compareParsedUpdateVersions(left: ParsedUpdateVersion, right: ParsedUpdateVersion): number {
  for (let index = 0; index < left.core.length; index += 1) {
    const comparison = compareNumericVersionIdentifier(left.core[index], right.core[index]);
    if (comparison !== 0) return comparison;
  }
  if (!left.prerelease.length || !right.prerelease.length) {
    if (left.prerelease.length === right.prerelease.length) return 0;
    return left.prerelease.length ? -1 : 1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = left.prerelease[index];
    const rightIdentifier = right.prerelease[index];
    if (leftIdentifier === undefined || rightIdentifier === undefined) return leftIdentifier === undefined ? -1 : 1;
    if (leftIdentifier === rightIdentifier) continue;
    const leftNumeric = /^\d+$/.test(leftIdentifier);
    const rightNumeric = /^\d+$/.test(rightIdentifier);
    if (leftNumeric && rightNumeric) return compareNumericVersionIdentifier(leftIdentifier, rightIdentifier);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftIdentifier < rightIdentifier ? -1 : 1;
  }
  return 0;
}

export function isUpdateIgnored(info: api.UpdateInfo | null, ignoredVersion: string | undefined): boolean {
  const latest = info?.latest_version;
  if (!latest || !ignoredVersion) return false;
  const parsedLatest = parseUpdateVersion(latest);
  const parsedIgnored = parseUpdateVersion(ignoredVersion);
  if (!parsedLatest || !parsedIgnored) return normalizeUpdateVersion(latest) === normalizeUpdateVersion(ignoredVersion);
  return compareParsedUpdateVersions(parsedLatest, parsedIgnored) <= 0;
}

export type AppUpdateStatus = "available" | "ignored" | "upToDate" | "failed" | "unchecked";

/**
 * What the update surfaces may claim about the app itself.
 *
 * `upToDate` means a finished check compared versions and found nothing newer.
 * "No result yet" and "the check failed" are not up to date: the settings tile
 * rendered both as "已是最新" next to a changelog that already listed a newer
 * release, which is what #16630 reported. An ignored release stays visible as
 * ignored instead of disappearing behind the same false claim.
 */
export function deriveAppUpdateStatus(state: { updateAvailable: boolean; latestVersion?: string | null | undefined; ignoredVersion?: string | null | undefined; checkFailed: boolean; hasCheckResult: boolean }): AppUpdateStatus {
  const latest = state.latestVersion?.trim();
  // Only the version the user actually chose to ignore may be called ignored;
  // a feed that moved past it is "available", one that lags it is still up to date.
  const ignored = Boolean(latest && state.ignoredVersion && normalizeUpdateVersion(latest) === normalizeUpdateVersion(state.ignoredVersion));
  if (state.updateAvailable) return ignored ? "ignored" : "available";
  if (state.checkFailed) return "failed";
  if (!state.hasCheckResult) return "unchecked";
  return ignored ? "ignored" : "upToDate";
}

/**
 * Message behind a failed check. The settings tile receives only booleans through
 * App.vue's props, so it cannot render the reason on its own; App.vue is outside
 * this change (concurrent PRs). Same singleton shape as `promotedBuild.ts`.
 */
export const appUpdateCheckError = ref("");

/**
 * The update info as the UI should see it. An ignored version is hidden here
 * rather than in each consumer: the dialog renders from `updateInfo` directly
 * and only the toolbar badge consulted `isUpdateIgnored`, so "Ignore this
 * version" cleared the badge but left the dialog still offering the release
 * (#13626). A downloaded or prepared package is never hidden — the user
 * already has it and the install action must stay reachable.
 */
export function effectiveUpdateInfo(info: api.UpdateInfo | null, ignoredVersion: string | undefined, hasPreparedUpdate: boolean): api.UpdateInfo | null {
  if (!info || hasPreparedUpdate || !isUpdateIgnored(info, ignoredVersion)) return info;
  return { ...info, update_available: false };
}

export function isNewerRemoteVersion(latest: string, cached: string): boolean {
  const parsedLatest = parseUpdateVersion(latest);
  const parsedCached = parseUpdateVersion(cached);
  if (!parsedLatest || !parsedCached) return normalizeUpdateVersion(latest) !== normalizeUpdateVersion(cached);
  return compareParsedUpdateVersions(parsedLatest, parsedCached) > 0;
}

/**
 * A prepared package only stays meaningful while it is newer than the running
 * build. Replacing the app outside this process (manual DMG/installer upgrade,
 * or a bundle swapped by an external updater) leaves the old package in the
 * update cache, and the badge then advertises a version the app already runs
 * (#13562). An unknown version is never treated as obsolete.
 */
export function isPreparedUpdateObsolete(preparedVersion: string, currentVersion: string, channel: SettingsUpdateChannel = "stable"): boolean {
  if (!preparedVersion || !currentVersion) return false;
  const prepared = parseUpdateVersion(preparedVersion);
  const current = parseUpdateVersion(currentVersion);
  if (prepared && current && prepared.core.join(".") === current.core.join(".")) {
    if (channel === "beta" && prepared.prerelease.length && !current.prerelease.length) return false;
    // Promotion keeps the beta binary, so a stable manifest with the same
    // base version does not represent a package the running build needs.
    if (channel === "stable" && !prepared.prerelease.length && current.prerelease.length) return true;
  }
  return !isNewerRemoteVersion(preparedVersion, currentVersion);
}

export { normalizeUpdateDownloadSource };

export function tagVersion(version: string): string {
  const trimmed = version.trim();
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function resolveUpdateReleaseUrl(info: api.UpdateInfo | null, source: unknown, fallbackUrl: string): string {
  const normalizedSource = normalizeUpdateDownloadSource(source);
  // The user can switch sources while an update is cached.
  if (info?.release_tag || info?.latest_version) {
    if (normalizedSource === "cnb" || info.release_url?.startsWith("https://cnb.cool/dbxio.com/dbx/-/releases/")) {
      return resolveReleaseTagUrl(info.release_tag || info.latest_version, normalizedSource);
    }
  }
  if (normalizedSource === "cnb") return "https://cnb.cool/dbxio.com/dbx/-/releases";
  return info?.release_url || fallbackUrl;
}

/**
 * 按版本 tag 解析“下载页”地址：CNB 源指向 CNB 的 release 页，其余指向 GitHub release 页。
 * 用于历史版本回退：只做跳转，不在应用内下载/安装旧版本。
 */
export function resolveReleaseTagUrl(tag: string, source: unknown): string {
  const normalizedTag = tagVersion(tag);
  if (normalizeUpdateDownloadSource(source) === "cnb") {
    return `https://cnb.cool/dbxio.com/dbx/-/releases/tag/${encodeURIComponent(normalizedTag)}`;
  }
  return `https://github.com/t8y2/dbx/releases/tag/${encodeURIComponent(normalizedTag)}`;
}

export async function resolveUpdaterProxy(): Promise<string | undefined> {
  if (!isTauriRuntime()) return undefined;
  try {
    const proxy = await api.getSystemProxyUrl();
    return proxy || undefined;
  } catch {
    return undefined;
  }
}

export function useAppUpdater(options: UseAppUpdaterOptions = {}) {
  const { t } = useI18n();
  const settingsStore = useSettingsStore();
  const updaterDisabled = import.meta.env.VITE_DBX_DISABLE_UPDATER === "1";
  type Phase = "idle" | "checking" | "downloading" | "ready" | "preparing" | "installing" | "restart";
  const phase = ref<Phase>("idle");
  const downloaded = ref<api.DownloadedUpdate | null>(null);
  const updateInfo = ref<api.UpdateInfo | null>(null);
  const updateInstallSource = ref<UpdateInstallSource>(null);
  const updateInstallSourceKnown = ref(false);
  const updateCheckMessage = ref("");
  const updateCheckFailed = ref(false);
  const showUpdateDialog = ref(false);
  const downloadProgress = ref<number | null>(null);
  const downloadRoute = ref<UpdateDownloadProgress["route"]>();
  function applyDownloadProgress(progress: UpdateDownloadProgress | null) {
    downloadProgress.value = updateProgressPercent(progress);
    downloadRoute.value = progress?.route;
  }
  const observedDownload = ref<RunningUpdateDownload | null>(null);
  const downloadVersion = computed(() => observedDownload.value?.version ?? updateInfo.value?.latest_version);
  const isIgnoringUpdate = ref(false);
  const checkingUpdates = computed(() => phase.value === "checking");
  const isDownloadingUpdate = computed(() => phase.value === "downloading");
  const updateDownloaded = computed(() => downloaded.value !== null);
  const updateDownloadedVersion = computed(() => downloaded.value?.version ?? "");
  const isPreparingUpdate = computed(() => phase.value === "preparing");
  const isInstallingUpdate = computed(() => phase.value === "installing" || isPreparingUpdate.value);
  const updateReady = computed(() => phase.value === "restart");
  const activeTaskCount = computed(() => Math.max(0, Math.trunc(options.getActiveTaskCount?.() ?? 0)));
  const autoUpdateEnabled = computed(() => settingsStore.editorSettings.autoUpdateApp !== false && updateInstallSource.value !== "scoop");
  const updateChannel = computed<SettingsUpdateChannel>(() => settingsStore.editorSettings.updateChannel ?? "stable");
  // Hiding the toolbar update entry opts the app out of background update
  // nagging (#11041): silent startup/hourly/retry checks stop, while the
  // explicit "Check for updates" action in settings keeps working.
  const updateEntryVisible = computed(() => settingsStore.editorSettings.toolbarItems?.checkUpdates !== false);
  const hasUpdateAvailable = computed(() => isDownloadingUpdate.value || ((updateDownloaded.value || updateReady.value || updateInfo.value?.update_available === true) && !isUpdateIgnored(updateInfo.value, settingsStore.editorSettings.ignoredUpdateVersion)));
  /** What the update dialog renders: an ignored release stops offering itself. */
  const visibleUpdateInfo = computed(() => effectiveUpdateInfo(updateInfo.value, settingsStore.editorSettings.ignoredUpdateVersion, updateDownloaded.value || updateReady.value));
  /**
   * The ignored version that is currently suppressing an available release.
   * Without it the dialog fell through to "up to date", which is untrue while a
   * newer release exists (#13880), and there was no way to undo the ignore.
   */
  // `isUpdateIgnored` is only a version comparison, so it also matches once the user
  // has upgraded past the ignored version; require a release that is actually on offer.
  const ignoredReleaseVersion = computed(() => (updateDownloaded.value || updateReady.value || updateInfo.value?.update_available !== true || !isUpdateIgnored(updateInfo.value, settingsStore.editorSettings.ignoredUpdateVersion) ? "" : (settingsStore.editorSettings.ignoredUpdateVersion ?? "")));
  const latestReleaseUrl = "https://github.com/t8y2/dbx/releases/latest";
  let generation = 0;
  let activeDownload: Promise<void> | undefined;
  let ownedDownloadAttemptId: string | undefined;
  let automaticDownload = false;
  let silentCheck = false;
  let cancellation: Promise<void> | undefined;
  let cancelOperation: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let hourlyTimer: ReturnType<typeof setInterval> | undefined;
  let retries = 0;
  let initialized = false;
  let startupCacheRestored = false;
  let disposed = false;
  let versionRecheckPending = false;
  let updatePreparationRelease: (() => void) | undefined;

  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  function fail(error: unknown) {
    updateCheckFailed.value = true;
    updateCheckMessage.value = formatUpdateError(error instanceof Error ? error.message : String(error));
  }
  function clearError() {
    updateCheckFailed.value = false;
    updateCheckMessage.value = "";
  }
  // Publish the reason for surfaces that receive only props (see appUpdateCheckError).
  // Watching instead of assigning in fail() also covers the UPDATE_BUSY and install
  // error paths, which set the same two refs without going through fail().
  const stopAppUpdateCheckErrorWatch = watch(
    [updateCheckFailed, updateCheckMessage],
    ([failed, message]) => {
      appUpdateCheckError.value = failed ? message : "";
    },
    { immediate: true },
  );
  function scheduleRetry(options: { downloadAutomatically?: boolean } = {}) {
    clearRetry();
    if (!initialized || disposed || retries >= 3) return;
    const delay = [60_000, 300_000, 900_000][retries++];
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void checkUpdates({ silent: true, downloadAutomatically: options.downloadAutomatically });
    }, delay);
  }
  function setDownloaded(cache: api.DownloadedUpdate, currentVersion = updateInfo.value?.current_version ?? "", nextPhase: "checking" | "ready" = "ready") {
    downloaded.value = cache;
    updateInfo.value = {
      current_version: currentVersion,
      latest_version: cache.version,
      update_available: true,
      portable_mode: cache.portable_mode,
      manual_update_only: false,
      install_source: updateInstallSource.value === "scoop" ? "scoop" : "native",
      release_name: tagVersion(cache.version),
      release_url: cache.release_url,
      release_notes: cache.release_notes,
      channel: cache.channel ?? "stable",
      release_tag: cache.release_tag ?? tagVersion(cache.version),
      is_promoted: cache.is_promoted ?? cache.channel !== "beta",
    };
    phase.value = nextPhase;
    downloadRoute.value = undefined;
    downloadProgress.value = 100;
    retries = 0;
    clearRetry();
    clearError();
  }
  function openUrl(url: string) {
    if (isTauriRuntime()) void import("@tauri-apps/plugin-shell").then(({ open }) => open(url));
    else window.open(url, "_blank", "noopener,noreferrer");
  }
  function openLatestRelease() {
    openUrl(resolveUpdateReleaseUrl(updateInfo.value, settingsStore.editorSettings.updateDownloadSource, latestReleaseUrl));
  }
  function formatUpdateError(message: string): string {
    const lower = message.toLowerCase();
    if (lower.includes("cancel")) return t("updates.downloadCanceled");
    if (lower.includes("403") || lower.includes("rate limit")) return t("updates.rateLimited");
    // A blocked update cache is a local write problem, not a download problem.
    if (lower.includes("update cache")) return t("updates.cacheWriteFailed", { error: message });
    if (["stalled", "timeout", "all available mirrors", "error sending request", "failed to download"].some((part) => lower.includes(part))) return t("updates.networkOrMirrorFailed");
    return t("updates.downloadFailed", { error: message });
  }
  function formatInstallError(message: string): string {
    if (message.toLowerCase().includes("powershell")) return t("updates.portableHelperFailed", { error: message });
    return t("updates.installFailed", { error: message });
  }
  /**
   * A beta build promoted to stable is not rebuilt, so the installed binary
   * keeps its beta version and only the stable manifest names the promotion
   * (`promoted_from`). A beta-channel check never reads that manifest, so a
   * user who installs the stable build by hand keeps seeing the beta version
   * forever (#14739): no update check they can run records the promotion.
   * When the running build is still a prerelease and the channel check did
   * not prove a promotion, ask the stable manifest directly. Best-effort:
   * the channel check already succeeded, and the next hourly check retries.
   * The stable result never replaces the channel's update info; it only
   * teaches the app that this build is the stable release.
   */
  async function recordPromotionFromStableChannel(info: api.UpdateInfo) {
    if (updateChannel.value !== "beta" || !isPrereleaseBuild(info.current_version) || isPromotedBuild(info.current_version)) return;
    try {
      const stableInfo = await api.checkForUpdates(currentLocale(), normalizeUpdateDownloadSource(settingsStore.editorSettings.updateDownloadSource), "stable");
      recordPromotedBuild(stableInfo);
    } catch {
      /* Promotion lookup is best-effort; the channel check already succeeded. */
    }
  }
  async function checkUpdates(checkOptions: CheckUpdatesOptions = {}) {
    if (updaterDisabled || disposed || isIgnoringUpdate.value) return;
    if (checkOptions.silent && !updateEntryVisible.value) return;
    if (shouldOpenUpdateDialog(checkOptions)) showUpdateDialog.value = true;
    // A downloaded-but-uninstalled update keeps the app in the ready phase; checks
    // continue so a newer release can replace the cached package.
    if (phase.value !== "idle" && phase.value !== "ready") {
      if (phase.value === "checking" && !checkOptions.silent) silentCheck = false;
      return;
    }
    clearRetry();
    const token = ++generation;
    silentCheck = checkOptions.silent === true;
    phase.value = "checking";
    clearError();
    try {
      if (isUpdatePreviewMockEnabled()) {
        if (token !== generation || disposed) return;
        updateInstallSource.value = "native";
        updateInstallSourceKnown.value = true;
        updateInfo.value = previewAppUpdateInfo(updateInfo.value?.current_version || "");
        phase.value = "idle";
        return;
      }
      if (isTauriRuntime() && !settingsStore.isEditorSettingsLoaded) await settingsStore.initEditorSettings();
      if (isTauriRuntime() && !updateInstallSourceKnown.value) {
        updateInstallSource.value = await api.getUpdateInstallSource();
        updateInstallSourceKnown.value = true;
      }
      if (token !== generation || disposed) return;
      if (checkOptions.silent && !updateEntryVisible.value) {
        phase.value = downloaded.value ? "ready" : "idle";
        return;
      }
      await restoreStartupCache(token);
      if (token !== generation || disposed) return;
      if (isTauriRuntime() && !downloaded.value) {
        const state = await api.getUpdateDownloadState().catch(() => null);
        if (token !== generation || disposed) return;
        // A shared download remains visible even when the release feed is unreachable.
        if (state?.state === "downloading") {
          void observeNativeDownload(state, token, checkOptions.silent === true);
          return;
        }
        if (state?.state === "ready") await adoptNativeDownload(state.update, token, "checking");
        if (token !== generation || disposed) return;
      }
      if (token !== generation || disposed) return;
      const info = await api.checkForUpdates(currentLocale(), normalizeUpdateDownloadSource(settingsStore.editorSettings.updateDownloadSource), updateChannel.value);
      if (token !== generation || disposed) return;
      updateInstallSource.value = info.install_source ?? updateInstallSource.value;
      updateInstallSourceKnown.value = updateInstallSource.value !== null;
      updateInfo.value = info;
      recordPromotedBuild(info);
      await recordPromotionFromStableChannel(info);
      if (token !== generation || disposed) return;
      // Installation may have started while the check was in flight; only restore
      // the phase this check itself owns.
      if (phase.value === "checking") phase.value = downloaded.value ? "ready" : "idle";
      if (!info.update_available) {
        updateCheckMessage.value = t("updates.upToDate", { version: displayAppVersion(info.current_version) });
        // The remote no longer offers a newer release, but a package from an
        // earlier download can still sit in the cache. Drop it once the running
        // build already satisfies it, otherwise the update badge never clears
        // and the dialog claims an update is downloaded with no way to install
        // it (#13562).
        const prepared = downloaded.value;
        if (prepared && isPreparedUpdateObsolete(prepared.version, info.current_version, info.channel)) {
          await discardSupersededUpdate(prepared);
          if (token !== generation || disposed) return;
        }
      }
      if (updateInstallSource.value === "scoop" || info.install_source === "scoop") return;
      if (canDownloadAndInstallUpdate(info, isTauriRuntime()) && !isUpdateIgnored(info, settingsStore.editorSettings.ignoredUpdateVersion)) {
        const cached = downloaded.value;
        if (cached && !isNewerRemoteVersion(info.latest_version, cached.version)) {
          // Keep a prepared package installable without replacing it automatically.
          if (!autoUpdateEnabled.value) setDownloaded(cached);
          return;
        }
        // A cached package older than the remote release must not mask the newer version.
        if (cached && !(await discardSupersededUpdate(cached))) return;
        if (token !== generation || disposed) return;
        const nativeState = await api.getUpdateDownloadState().catch(() => null);
        if (token !== generation || disposed) return;
        if (nativeState?.state === "downloading") {
          void observeNativeDownload(nativeState, token, checkOptions.silent === true);
          return;
        }
        if (nativeState?.state === "ready") {
          if (await adoptNativeDownload(nativeState.update, token)) return;
          if (token !== generation || disposed || (nativeState.update.channel ?? "stable") !== updateChannel.value || !isNewerRemoteVersion(info.latest_version, nativeState.update.version)) return;
          if (!(await discardSupersededUpdate(nativeState.update)) || token !== generation || disposed) return;
        }
        if (nativeState?.state === "installing" || !autoUpdateEnabled.value || checkOptions.downloadAutomatically === false) return;
        await downloadUpdateInBackground(true);
      }
    } catch (error) {
      if (token !== generation || disposed) return;
      if (phase.value === "checking") phase.value = downloaded.value ? "ready" : "idle";
      fail(error);
      scheduleRetry({ downloadAutomatically: checkOptions.downloadAutomatically });
    }
  }
  async function discardSupersededUpdate(cache: api.DownloadedUpdate): Promise<boolean> {
    if (isInstallingUpdate.value || isIgnoringUpdate.value) return false;
    try {
      await api.discardDownloadedUpdate(cache.cache_id);
      if (downloaded.value?.cache_id === cache.cache_id) {
        downloaded.value = null;
        applyDownloadProgress(null);
        if (phase.value === "ready" || phase.value === "checking") phase.value = "idle";
      }
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  }
  async function adoptNativeDownload(cache: api.DownloadedUpdate, token: number, nextPhase: "checking" | "ready" = "ready"): Promise<boolean> {
    const currentVersion = updateInfo.value?.current_version || (await api.getAppVersion().catch(() => ""));
    if (token !== generation || disposed) return false;
    const channel = cache.channel ?? "stable";
    const offer = updateInfo.value;
    if (channel !== updateChannel.value || (offer?.update_available && isNewerRemoteVersion(offer.latest_version, cache.version)) || isPreparedUpdateObsolete(cache.version, currentVersion, channel)) return false;
    if (isUpdateIgnored({ latest_version: cache.version } as api.UpdateInfo, settingsStore.editorSettings.ignoredUpdateVersion)) return false;
    setDownloaded(cache, currentVersion, nextPhase);
    return true;
  }

  async function observeNativeDownload(initial: RunningUpdateDownload, token: number, background = false) {
    let state: UpdateDownloadState = initial;
    clearError();
    clearRetry();
    phase.value = "downloading";
    try {
      while (state.state === "downloading") {
        observedDownload.value = state;
        applyDownloadProgress(state.progress);
        await new Promise<void>((resolve) => setTimeout(resolve, UPDATE_DOWNLOAD_POLL_MS));
        if (token !== generation || disposed) return;
        state = await api.getUpdateDownloadState();
        if (token !== generation || disposed) return;
      }
      if (state.state === "ready") await adoptNativeDownload(state.update, token);
    } catch (error) {
      if (token === generation && !disposed) fail(error);
    } finally {
      if (token === generation && !disposed) {
        observedDownload.value = null;
        if (phase.value === "downloading") {
          phase.value = "idle";
          applyDownloadProgress(null);
        }
      }
    }
    if (token === generation && !disposed && (state.state === "idle" || state.state === "ready") && !updateInfo.value) {
      // Refresh after the shared attempt ends without a usable package or release offer.
      void checkUpdates({ silent: background, openDialog: false, downloadAutomatically: false });
    }
  }

  async function downloadUpdateInBackground(automatic = false) {
    if (updaterDisabled || disposed || isIgnoringUpdate.value || phase.value !== "idle" || activeDownload || downloaded.value || !updateInstallSourceKnown.value || !canDownloadAndInstallUpdate(updateInfo.value, isTauriRuntime())) return;
    if (automatic && !autoUpdateEnabled.value) return;
    automaticDownload = automatic;
    const version = updateInfo.value!.latest_version;
    const channel = updateChannel.value;
    const token = ++generation;
    const attemptId = uuid();
    ownedDownloadAttemptId = attemptId;
    phase.value = "downloading";
    applyDownloadProgress(null);
    clearError();
    clearRetry();
    const run = async () => {
      let unlisten: (() => void) | undefined;
      try {
        await cancellation;
        if (token !== generation || disposed) return;
        const { listen } = await import("@tauri-apps/api/event");
        unlisten = await listen<UpdateDownloadProgress>("update-download-progress", ({ payload }) => {
          if (token !== generation || payload.attempt_id !== attemptId || payload.version !== version) return;
          applyDownloadProgress(payload);
        });
        if (token !== generation || disposed) return;
        const source = normalizeUpdateDownloadSource(settingsStore.editorSettings.updateDownloadSource);
        const releaseTag = updateInfo.value?.release_tag;
        const cache = releaseTag ? await api.downloadUpdate(source, version, attemptId, updateInfo.value?.release_notes, channel, releaseTag) : await api.downloadUpdate(source, version, attemptId, updateInfo.value?.release_notes, channel);
        if (token !== generation || disposed) return;
        if (cache.version !== version) throw new Error("Downloaded update version changed; check for updates again.");
        setDownloaded(cache);
      } catch (error) {
        if (token !== generation || disposed) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message === "UPDATE_BUSY") {
          ownedDownloadAttemptId = undefined;
          const state = await api.getUpdateDownloadState().catch(() => null);
          if (token !== generation || disposed) return;
          if (state?.state === "downloading") {
            await observeNativeDownload(state, token, automatic);
            return;
          }
          if (state?.state === "ready" && (await adoptNativeDownload(state.update, token))) return;
          if (token !== generation || disposed) return;
          phase.value = "idle";
          if (state?.state !== "idle") {
            updateCheckFailed.value = true;
            updateCheckMessage.value = t("updates.updating");
          }
          scheduleRetry();
          return;
        }
        phase.value = "idle";
        applyDownloadProgress(null);
        if (isDownloadCancellationError(message)) {
          // Another window can cancel this attempt, so this window's generation
          // is unchanged. Treat the backend cancellation as terminal instead of
          // scheduling a retry that silently starts the download again.
          clearError();
          clearRetry();
          return;
        }
        fail(error);
        if ((message.includes("VERSION_CHANGED") || message.toLowerCase().includes("version changed")) && !versionRecheckPending) {
          versionRecheckPending = true;
          setTimeout(() => {
            void checkUpdates({ silent: automatic, openDialog: false }).finally(() => {
              versionRecheckPending = false;
            });
          });
        } else scheduleRetry();
      } finally {
        unlisten?.();
      }
    };
    activeDownload = run();
    try {
      await activeDownload;
    } finally {
      activeDownload = undefined;
      ownedDownloadAttemptId = undefined;
      automaticDownload = false;
    }
  }
  function cancelDownload(cancelObserved = false): Promise<void> {
    if (cancelOperation) return cancelOperation;
    cancelOperation = cancelDownloadImpl(cancelObserved).finally(() => {
      cancelOperation = undefined;
    });
    return cancelOperation;
  }
  async function cancelDownloadImpl(cancelObserved: boolean) {
    clearRetry();
    const token = ++generation;
    const running = activeDownload;
    const observed = observedDownload.value;
    const attemptId = ownedDownloadAttemptId ?? (cancelObserved ? observed?.attempt_id : undefined);
    observedDownload.value = null;
    if (phase.value === "checking") phase.value = downloaded.value ? "ready" : "idle";
    if (!running && !observed) return;
    const pending = attemptId ? api.cancelUpdateDownload(attemptId) : undefined;
    cancellation = pending;
    try {
      await pending;
      await running;
      if (attemptId && token === generation && !disposed) {
        const cache = await api.getDownloadedUpdate();
        if (cache && token === generation && !disposed) await adoptNativeDownload(cache, token);
      }
    } finally {
      if (cancellation === pending) cancellation = undefined;
      if (token === generation && phase.value === "downloading") {
        phase.value = "idle";
        applyDownloadProgress(null);
      }
    }
    if (cancelObserved && observed && token === generation && !disposed && !updateInfo.value) {
      void checkUpdates({ openDialog: false, downloadAutomatically: false });
    }
  }
  async function changeUpdateDownloadSource(source: SettingsUpdateDownloadSource) {
    if (isIgnoringUpdate.value || isInstallingUpdate.value) return;
    try {
      await settingsStore.updateEditorSettingsAndPersist({ updateDownloadSource: source });
      if (downloaded.value || updateReady.value || isInstallingUpdate.value) return;
      await cancelDownload(true);
      retries = 0;
      await checkUpdates();
    } catch (error) {
      fail(error);
    }
  }
  async function changeUpdateChannel(channel: SettingsUpdateChannel) {
    if (isIgnoringUpdate.value || isInstallingUpdate.value) return;
    try {
      await cancelDownload(true);
      const cache = downloaded.value ?? (await api.getDownloadedUpdate().catch(() => null));
      downloaded.value = null;
      updateInfo.value = null;
      phase.value = "idle";
      if (cache && (cache.channel ?? "stable") !== channel) await api.discardDownloadedUpdate(cache.cache_id);
      if (updateChannel.value !== channel) await settingsStore.updateEditorSettingsAndPersist({ updateChannel: channel });
      await checkUpdates();
    } catch (error) {
      fail(error);
    }
  }
  async function ignoreCurrentVersion() {
    const version = updateInfo.value?.latest_version;
    if (!version || isIgnoringUpdate.value || isInstallingUpdate.value || updateReady.value) return;
    isIgnoringUpdate.value = true;
    try {
      await cancelDownload(true);
      await settingsStore.updateEditorSettingsAndPersist({ ignoredUpdateVersion: version });
      const cache = downloaded.value ?? (await api.getDownloadedUpdate().catch(() => null));
      downloaded.value = null;
      phase.value = "idle";
      if (cache?.version === version) await api.discardDownloadedUpdate(cache.cache_id);
      showUpdateDialog.value = false;
    } catch (error) {
      fail(error);
    } finally {
      isIgnoringUpdate.value = false;
    }
  }
  /** Undoes "ignore this version" so the release is offered again (#13880). */
  async function restoreIgnoredVersion() {
    if (!settingsStore.editorSettings.ignoredUpdateVersion || isIgnoringUpdate.value) return;
    isIgnoringUpdate.value = true;
    try {
      await settingsStore.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "" });
    } catch (error) {
      fail(error);
      return;
    } finally {
      isIgnoringUpdate.value = false;
    }
    // Release the guard first: checkUpdates() returns early while isIgnoringUpdate is set,
    // and a silent check is skipped when the toolbar entry is hidden. The dialog is open
    // here, so a normal check cannot surprise anyone.
    await checkUpdates();
  }
  async function performInstall(restartOnly: boolean) {
    if (!isTauriRuntime() || !updateInstallSourceKnown.value || updateInstallSource.value !== "native" || isInstallingUpdate.value || isIgnoringUpdate.value || (!restartOnly && !downloaded.value)) return;
    const cache = downloaded.value;
    let release: (() => void) | undefined;
    phase.value = "preparing";
    clearError();
    let installed = restartOnly;
    let failed = false;
    try {
      release = await options.prepareForUpdate?.();
      updatePreparationRelease = release;
      if (shouldBlockAppUpdate(activeTaskCount.value)) throw new UpdatePreparationError(t("updates.activeTasksBlockUpdate", { count: activeTaskCount.value }), "tasks");
      phase.value = "installing";
      if (!restartOnly && cache) {
        await api.installDownloadedUpdate(cache.cache_id, cache.version);
        installed = true;
        downloaded.value = null;
      }
      // Windows installers and the portable helper own process replacement/relaunch.
      if (!cache?.portable_mode && !navigator.userAgent.includes("Windows")) {
        phase.value = "restart";
        await api.relaunchApp();
      }
    } catch (error) {
      failed = true;
      phase.value = installed ? "restart" : "ready";
      updateCheckFailed.value = true;
      const message = error instanceof Error ? error.message : String(error);
      // A held-back update was never attempted: say that plainly and keep the
      // reason (which dialog to close) instead of calling it an install failure.
      if (installed) updateCheckMessage.value = t("updates.restartFailed", { error: message });
      else if (isUpdatePreparationError(error)) updateCheckMessage.value = t("updates.updateBlocked", { error: message });
      else updateCheckMessage.value = formatInstallError(message);
    } finally {
      // Successful handoff must keep every window frozen until the process exits.
      if (failed) {
        release?.();
        updatePreparationRelease = undefined;
      }
      if (!installed && cache) {
        try {
          const restored = await api.getDownloadedUpdate();
          if (!restored || restored.cache_id !== cache.cache_id) {
            downloaded.value = null;
            phase.value = "idle";
          }
        } catch {
          /* Keep the original installation error available for retry. */
        }
      }
    }
  }
  async function installDownloadedUpdate() {
    if (updaterDisabled) return;
    await performInstall(false);
  }
  async function restartApp() {
    if (updaterDisabled) return;
    if (updateReady.value) await performInstall(true);
  }
  async function restoreStartupCache(token: number) {
    if (!isTauriRuntime() || startupCacheRestored) return;
    try {
      const cache = await api.getDownloadedUpdate();
      if (token !== generation || disposed) return;
      if (cache) {
        const channel = cache.channel ?? "stable";
        const currentVersion = await api.getAppVersion().catch(() => updateInfo.value?.current_version ?? "");
        if (token !== generation || disposed) return;
        const ignored = isUpdateIgnored({ latest_version: cache.version } as api.UpdateInfo, settingsStore.editorSettings.ignoredUpdateVersion);
        // An upgrade outside this process can leave a package for a version we already run (#13562).
        if (channel !== updateChannel.value || ignored || isPreparedUpdateObsolete(cache.version, currentVersion, channel)) await api.discardDownloadedUpdate(cache.cache_id);
        else setDownloaded(cache, currentVersion, "checking");
      }
      if (token === generation && !disposed) startupCacheRestored = true;
    } catch (error) {
      if (token === generation && !disposed) fail(error);
    }
  }
  async function initialize() {
    if (initialized || disposed || updaterDisabled) return;
    if (isTauriRuntime() && !settingsStore.isEditorSettingsLoaded) {
      try {
        await settingsStore.initEditorSettings();
      } catch (error) {
        if (!disposed) fail(error);
        return;
      }
    }
    if (initialized || disposed) return;
    initialized = true;
    // Read the install source before restoring a cached package or adopting a
    // native download: Scoop-managed builds must never surface an install entry.
    if (isTauriRuntime() && !updateInstallSourceKnown.value) {
      try {
        updateInstallSource.value = await api.getUpdateInstallSource();
        updateInstallSourceKnown.value = updateInstallSource.value !== null;
      } catch (error) {
        if (!disposed) fail(error);
      }
    }
    if (disposed) return;
    // The first check also restores the cache if it started before initialization.
    if (isTauriRuntime() && updateInstallSourceKnown.value && phase.value === "idle" && !activeDownload) {
      const token = ++generation;
      phase.value = "checking";
      await restoreStartupCache(token);
      if (token === generation && phase.value === "checking") phase.value = downloaded.value ? "ready" : "idle";
    }
    if (disposed) return;
    hourlyTimer = setInterval(() => {
      if (!retryTimer) {
        retries = 0;
        void checkUpdates({ silent: true });
      }
    }, 3_600_000);
    void checkUpdates({ silent: true });
  }
  const stopSettingsWatch = watch(autoUpdateEnabled, (enabled) => {
    if (disposed) return;
    if (!enabled) {
      clearRetry();
      if (automaticDownload) void cancelDownload().catch(fail);
      return;
    }
    if (!initialized) return;
    void (cancelOperation ?? Promise.resolve())
      .then(() => {
        if (autoUpdateEnabled.value && !disposed) void checkUpdates({ silent: true });
      })
      .catch(fail);
  });
  const stopChannelWatch = watch(updateChannel, (channel, previous) => {
    // Startup restores persisted settings after this composable is created.
    // initialize() owns the first silent check; hydration is not a user switch.
    if (!initialized || disposed || channel === previous || isIgnoringUpdate.value) return;
    void changeUpdateChannel(channel).catch(fail);
  });
  // Hiding the toolbar entry mid-session must also stop background activity,
  // and re-showing it resumes the silent checks.
  const stopUpdateEntryWatch = watch(updateEntryVisible, (visible) => {
    if (disposed) return;
    if (!visible) {
      clearRetry();
      if (automaticDownload || (checkingUpdates.value && silentCheck)) void cancelDownload().catch(fail);
      return;
    }
    if (!initialized) return;
    void (cancelOperation ?? Promise.resolve())
      .then(() => {
        if (updateEntryVisible.value && !disposed) void checkUpdates({ silent: true });
      })
      .catch(fail);
  });
  function dispose() {
    disposed = true;
    clearRetry();
    clearInterval(hourlyTimer);
    stopSettingsWatch();
    stopChannelWatch();
    stopUpdateEntryWatch();
    stopAppUpdateCheckErrorWatch();
    updatePreparationRelease?.();
    updatePreparationRelease = undefined;
    void cancelDownload().catch(() => {});
  }
  onScopeDispose(dispose);
  return {
    phase,
    checkingUpdates,
    updateInfo,
    updateInstallSource,
    updateInstallSourceKnown,
    visibleUpdateInfo,
    updateCheckMessage,
    updateCheckFailed,
    showUpdateDialog,
    isDownloadingUpdate,
    downloadProgress,
    downloadRoute,
    downloadVersion,
    updateDownloaded,
    updateDownloadedVersion,
    isInstallingUpdate,
    isPreparingUpdate,
    updateReady,
    isIgnoringUpdate,
    activeTaskCount,
    hasUpdateAvailable,
    latestReleaseUrl,
    openUrl,
    checkUpdates,
    formatUpdateError,
    openLatestRelease,
    changeUpdateDownloadSource,
    changeUpdateChannel,
    ignoreCurrentVersion,
    restoreIgnoredVersion,
    ignoredReleaseVersion,
    downloadUpdateInBackground,
    cancelDownload: () => cancelDownload(true),
    installDownloadedUpdate,
    restartApp,
    initialize,
    dispose,
  };
}
