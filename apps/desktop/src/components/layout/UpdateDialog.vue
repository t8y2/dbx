<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, CheckCircle2, ChevronDown, Copy, Download, Loader2, RefreshCw, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getAppVersion, type UpdateInfo } from "@/lib/backend/api";
import type { AgentDriverInfo, McpServerStatus, UpdateDownloadRoute, UpdateDownloadSource } from "@/lib/backend/tauri";
import type { JdbcPluginStatus } from "@/types/database";
import { pluginSourceChange, type MarketplacePluginListing } from "@/lib/plugins/pluginMarketplace";
import { mcpUpdateAvailability } from "@/lib/mcp/mcpUpdateStatus";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { isUpdatePreviewMockEnabled } from "@/lib/updates/updatePreviewMock";
import { copyToClipboard } from "@/lib/common/clipboard";
import { canDownloadAndInstallUpdate, deriveAppUpdateStatus, isNewerRemoteVersion, resolveReleaseTagUrl } from "@/composables/useAppUpdater";
import type { ComponentUpdateCategory } from "@/composables/useComponentUpdates";
import { currentLocale } from "@/i18n";
import { displayAppVersion } from "@/lib/app/promotedBuild";
import { changelogLangFromLocale, createLatestRequestGuard, fetchChangelogIndex, type ChangelogReleaseSummary } from "@/lib/app/changelog";
import DriverInstallProgressCircle from "@/components/config/DriverInstallProgressCircle.vue";
import ChangelogPanel from "@/components/settings/ChangelogPanel.vue";
import { driverInstallProgressPercent, formatDriverInstallProgressText, type DriverInstallProgress } from "@/lib/connection/driverInstallProgressUi";

type UpdateTab = "app" | "changelog" | ComponentUpdateCategory;

const open = defineModel<boolean>("open", { required: true });

const props = withDefaults(
  defineProps<{
    updateInfo: UpdateInfo | null;
    updateInstallSourceKnown?: boolean;
    updateCheckMessage: string;
    isDownloadingUpdate: boolean;
    downloadProgress: number | null;
    downloadVersion?: string;
    downloadRoute?: UpdateDownloadRoute;
    updateDownloaded: boolean;
    updateDownloadedVersion?: string;
    /** Version the user ignored that is currently suppressing an available release. */
    ignoredReleaseVersion?: string;
    isInstallingUpdate: boolean;
    isPreparingUpdate?: boolean;
    updateReady: boolean;
    isIgnoringUpdate: boolean;
    activeTaskCount: number;
    checkingUpdates: boolean;
    updateCheckFailed: boolean;
    updateDownloadSource: UpdateDownloadSource;
    driverUpdates?: AgentDriverInfo[];
    driverBatchCompleted?: number;
    driverBatchTotal?: number;
    driverProgressMap?: Record<string, DriverInstallProgress | null | undefined>;
    jdbcUpdate?: JdbcPluginStatus | null;
    mcpUpdate?: McpServerStatus | null;
    mcpInstallError?: string;
    pluginUpdates?: MarketplacePluginListing[];
    componentUpdatesLoading?: boolean;
    componentUpdatesError?: string;
    componentUpdatesUpdating?: boolean;
    updatingComponent?: ComponentUpdateCategory | null;
    isUpdatingAll?: boolean;
  }>(),
  {
    driverUpdates: () => [],
    driverBatchCompleted: 0,
    driverBatchTotal: 0,
    driverProgressMap: () => ({}),
    jdbcUpdate: null,
    mcpUpdate: null,
    pluginUpdates: () => [],
    componentUpdatesLoading: false,
    componentUpdatesError: "",
    componentUpdatesUpdating: false,
    updatingComponent: null,
    isUpdatingAll: false,
    updateDownloadedVersion: "",
    ignoredReleaseVersion: "",
    updateInstallSourceKnown: false,
  },
);

const emit = defineEmits<{
  "check-updates": [];
  "open-latest-release": [];
  "download-in-background": [];
  "cancel-download": [];
  "install-downloaded": [];
  restart: [];
  "ignore-version": [];
  "restore-ignored-version": [];
  "change-download-source": [source: UpdateDownloadSource];
  "install-component-updates": [category: ComponentUpdateCategory];
  "update-all": [];
}>();

const { t, locale } = useI18n();
const isDesktop = isTauriRuntime() || isUpdatePreviewMockEnabled();
const selectedTab = ref<UpdateTab>("app");
const renderedNotes = ref("");

// Native download and install actions stay available without a remote offer (#13562).
const hasAppUpdate = computed(() => props.isDownloadingUpdate || props.updateDownloaded || props.updateReady || props.updateInfo?.update_available === true);
/** Only a finished comparison may claim "up to date"; a failed or missing result must not (#16630). */
const dialogAppUpdateStatus = computed(() =>
  deriveAppUpdateStatus({
    updateAvailable: props.updateInfo?.update_available === true,
    latestVersion: props.updateInfo?.latest_version,
    ignoredVersion: props.ignoredReleaseVersion,
    checkFailed: props.updateCheckFailed,
    hasCheckResult: props.updateInfo !== null,
  }),
);
const mcpAvailable = computed(() => (props.mcpUpdate ? mcpUpdateAvailability(props.mcpUpdate) === true : false));
const scoopAppUpdate = computed(() => props.updateInfo?.install_source === "scoop");
const SCOOP_APP_UPDATE_COMMAND = "scoop update dbx";
const scoopCommandCopied = ref(false);

async function copyScoopCommand() {
  try {
    await copyToClipboard(SCOOP_APP_UPDATE_COMMAND);
  } catch {
    return;
  }
  scoopCommandCopied.value = true;
  window.setTimeout(() => {
    scoopCommandCopied.value = false;
  }, 1500);
}

/** 历史版本每页条数（与更新日志一致，避免一次性铺开所有版本） */
const HISTORY_PAGE_SIZE = 10;
const historyLoading = ref(false);
const historyError = ref("");
/** 只需要版本号与日期，因此读轻量索引而不是整份更新日志正文 */
const historyReleases = ref<ChangelogReleaseSummary[]>([]);
const historyVisibleCount = ref(HISTORY_PAGE_SIZE);
const historyRequest = createLatestRequestGuard();
/** 弹窗可能在“检查更新”完成前打开，这里保存单独取到的应用版本用于比较 */
const fallbackVersion = ref("");
const changelogLang = computed(() => changelogLangFromLocale(locale.value || currentLocale()));
const currentVersion = computed(() => props.updateInfo?.current_version || fallbackVersion.value);
const stableDowngradeBlocked = computed(() => {
  const current = currentVersion.value.trim().replace(/^v/i, "");
  const latest = (props.updateInfo?.latest_version ?? "").trim().replace(/^v/i, "");
  const currentBase = current.split(/[+-]/, 1)[0];
  const latestBase = latest.split(/[+-]/, 1)[0];
  return props.updateInfo?.channel === "stable" && current.includes("-") && !props.updateInfo.update_available && Boolean(currentBase && latestBase) && isNewerRemoteVersion(currentBase, latestBase);
});
// 只保留低于当前版本的发布记录：新版本走“客户端更新”，这里专用于回退
const olderReleases = computed(() => {
  const current = currentVersion.value;
  if (!current) return [];
  return historyReleases.value.filter((release) => !release.tag.includes("-beta.") && isNewerRemoteVersion(current, release.tag));
});
const visibleOlderReleases = computed(() => olderReleases.value.slice(0, historyVisibleCount.value));
const hasMoreOlderReleases = computed(() => historyVisibleCount.value < olderReleases.value.length);
/** 历史版本默认折叠，避免挤压更新信息 */
const olderReleasesExpanded = ref(false);

const tabs = computed(() => {
  const available: Array<{ id: UpdateTab; label: string; count: number }> = [];
  // 客户端页签常驻：既承载更新流程，也是“回退到旧版本”的入口
  available.push({ id: "app", label: t("settings.updateClient"), count: hasAppUpdate.value ? 1 : 0 });
  if (props.driverUpdates.length) available.push({ id: "drivers", label: t("settings.updateDrivers"), count: props.driverUpdates.length });
  if (props.jdbcUpdate?.update_available) available.push({ id: "jdbc", label: t("settings.updateJdbc"), count: 1 });
  if (mcpAvailable.value) available.push({ id: "mcp", label: t("settings.updateMcp"), count: 1 });
  if (props.pluginUpdates.length) available.push({ id: "plugins", label: t("settings.updatePlugins"), count: props.pluginUpdates.length });
  available.push({ id: "changelog", label: t("settings.changelogTitle"), count: 0 });
  return available;
});
const totalUpdateCount = computed(() => tabs.value.reduce((total, tab) => total + tab.count, 0));
const hasComponentUpdates = computed(() => props.driverUpdates.length > 0 || props.jdbcUpdate?.update_available === true || mcpAvailable.value || props.pluginUpdates.length > 0);
const selectedCategory = computed<ComponentUpdateCategory | null>(() => (selectedTab.value === "app" || selectedTab.value === "changelog" ? null : selectedTab.value));
const selectedCategoryHasUpdate = computed(() => {
  if (selectedTab.value === "drivers") return props.driverUpdates.length > 0;
  if (selectedTab.value === "jdbc") return props.jdbcUpdate?.update_available === true;
  if (selectedTab.value === "mcp") return mcpAvailable.value;
  if (selectedTab.value === "plugins") return props.pluginUpdates.length > 0;
  return false;
});
const isAnyComponentUpdating = computed(() => props.componentUpdatesUpdating || props.updatingComponent !== null);

function getDriverProgress(dbType: string): DriverInstallProgress | null {
  return props.driverProgressMap?.[dbType] ?? null;
}

function isDriverProgressActive(dbType: string): boolean {
  const p = getDriverProgress(dbType);
  return Boolean(p && p.step !== "done" && p.step !== "all-done");
}

function getDriverProgressPercent(dbType: string): number | null {
  return driverInstallProgressPercent(getDriverProgress(dbType));
}

function getDriverProgressTitle(dbType: string): string {
  return formatDriverInstallProgressText(getDriverProgress(dbType), t) || t("driverStore.updating");
}

const updatingButtonText = computed(() => {
  if (props.driverBatchTotal > 0) {
    return t("driverStore.upgradingProgress", {
      current: props.driverBatchCompleted,
      total: props.driverBatchTotal,
    });
  }
  return t("updates.updating");
});

/**
 * "Update all" runs several categories in sequence and only the driver batch
 * reports a total, so the bar is determinate exactly when that count exists and
 * indeterminate otherwise instead of freezing at 0%.
 */
const updateAllProgress = computed(() => {
  if (props.driverBatchTotal <= 0) return null;
  return Math.min(100, Math.round((props.driverBatchCompleted / props.driverBatchTotal) * 100));
});

function downloadSourceLabel(host: string) {
  if (host === "cnb.cool") return t("updates.sourceCnb");
  if (host === "dl.dbxio.com") return t("updates.sourceOfficial");
  return host === "github.com" ? "GitHub" : host;
}

const downloadStatus = computed(() => {
  const route = props.downloadRoute;
  if (!route?.source) return "";
  const source = downloadSourceLabel(route.source);
  if (route.retry) return t("updates.sourceRetry", { source, ...route.retry });
  if (route.fallback_from) {
    return t(route.rate_limited ? "updates.sourceRateLimited" : "updates.sourceSwitched", { from: downloadSourceLabel(route.fallback_from), source });
  }
  return t("updates.sourceActive", { source });
});

/**
 * A download with no Content-Length reports `null`; the bar then pulses at a
 * fixed width so the user still sees motion, which is what the old disabled
 * "下载中 0%" button failed to convey.
 */
const downloadProgressWidth = computed(() => (props.downloadProgress === null ? null : Math.max(2, Math.min(100, props.downloadProgress))));
// Component update tasks are owned by the app-level composable. Closing the
// dialog only leaves them running in the background; replacing an app update
// is the only operation that must keep the modal open.
const isCloseBlocked = computed(() => props.isInstallingUpdate);
const blocksImplicitDismiss = computed(() => isCloseBlocked.value);
const canIgnoreVersion = computed(() => props.updateInfo?.update_available === true && !props.isDownloadingUpdate && !props.isInstallingUpdate && !props.updateReady && !props.isUpdatingAll);

/** 客户端页签默认收起历史版本，用户手动切过页签后不再自动切换 */
const userSelectedTab = ref(false);

function selectTab(tab: UpdateTab) {
  userSelectedTab.value = true;
  selectedTab.value = tab;
}

// 客户端页签常驻，但它没有更新时不应抢占默认落点：优先显示真正有待更新内容的页签
function pickDefaultTab(nextTabs: Array<{ id: UpdateTab; count: number }>): UpdateTab {
  return nextTabs.find((tab) => tab.count > 0)?.id ?? "app";
}

watch(
  [tabs, () => props.isDownloadingUpdate],
  ([nextTabs, isDownloading]) => {
    if (!userSelectedTab.value && isDownloading) {
      selectedTab.value = "app";
      return;
    }
    if (!nextTabs.some((tab) => tab.id === selectedTab.value)) {
      selectedTab.value = pickDefaultTab(nextTabs);
      return;
    }
    if (!userSelectedTab.value && selectedTab.value === "app" && !hasAppUpdate.value && nextTabs.some((tab) => tab.count > 0)) {
      selectedTab.value = pickDefaultTab(nextTabs);
    }
  },
  { immediate: true },
);

function handleOpenChange(nextOpen: boolean) {
  if (nextOpen) {
    open.value = true;
    return;
  }
  if (isCloseBlocked.value) return;
  open.value = false;
}

function handleOpenAutoFocus(event: Event) {
  // Opening the center should not make a tab or update action look selected by
  // keyboard focus. Keep focus inside the dialog; Tab still reaches its controls.
  if (event.target instanceof HTMLElement) {
    event.preventDefault();
    event.target.focus({ preventScroll: true });
  }
}

function openExternalUrl(url: string) {
  if (isTauriRuntime()) {
    import("@tauri-apps/plugin-shell").then(({ open }) => open(url));
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

async function loadOlderReleases() {
  const requestId = historyRequest.begin();
  historyLoading.value = true;
  historyError.value = "";
  try {
    // 弹窗可能在“检查更新”完成前打开：先取一次应用版本，否则无法判断哪些版本更低
    if (!props.updateInfo?.current_version && !fallbackVersion.value) {
      fallbackVersion.value = await getAppVersion().catch(() => "");
    }
    const data = await fetchChangelogIndex(changelogLang.value);
    if (!historyRequest.isCurrent(requestId)) return;
    historyReleases.value = data.releases;
  } catch (error) {
    if (!historyRequest.isCurrent(requestId)) return;
    historyError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (historyRequest.isCurrent(requestId)) historyLoading.value = false;
  }
}

function showMoreOlderReleases() {
  historyVisibleCount.value += HISTORY_PAGE_SIZE;
}

function toggleOlderReleases() {
  olderReleasesExpanded.value = !olderReleasesExpanded.value;
}

function formatOlderReleaseDate(dateStr: string) {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return dateStr;
  try {
    return new Intl.DateTimeFormat(locale.value || currentLocale(), { year: "numeric", month: "short", day: "numeric" }).format(date);
  } catch {
    return dateStr;
  }
}

// 回退只提供跳转：旧版本安装包由用户自行下载安装，应用不做静默降级
function openOlderReleasePage(tag: string) {
  openExternalUrl(resolveReleaseTagUrl(tag, props.updateDownloadSource));
}

watch(
  () => [open.value, changelogLang.value] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    // 每次打开弹窗都回到折叠状态，不残留上次展开的状态
    olderReleasesExpanded.value = false;
    void loadOlderReleases();
  },
  { immediate: true },
);

function handleReleaseNotesClick(event: MouseEvent) {
  const target = event.target as HTMLElement;
  const anchor = target.closest("a");
  if (!anchor) return;
  event.preventDefault();
  const url = anchor.getAttribute("href");
  if (!url || !/^https?:\/\//i.test(url)) return;
  openExternalUrl(url);
}

watch(
  () => props.updateInfo?.release_notes,
  async (notes) => {
    if (!notes) {
      renderedNotes.value = "";
      return;
    }
    const { Marked } = await import("marked");
    const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const marked = new Marked({
      breaks: true,
      gfm: true,
      renderer: {
        html: ({ text }) => escapeHtml(text),
        link({ href, tokens }) {
          const text = this.parser.parseInline(tokens);
          return /^https?:\/\//i.test(href) ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${text}</a>` : text;
        },
        image: ({ text }) => escapeHtml(text),
      },
    });
    // 已发布正文里的 HTML 注释（如 CNB 镜像幂等标记）在 GitHub 上不可见，转义前先剥离，避免以字面文本露出
    renderedNotes.value = marked.parse(notes.replace(/<!--[\s\S]*?-->/g, "")) as string;
  },
  { immediate: true },
);
</script>

<template>
  <Dialog :open="open" @update:open="handleOpenChange">
    <DialogContent
      class="sm:max-w-[700px]"
      :class="'flex max-h-[min(720px,calc(var(--dbx-viewport-height)-48px))] flex-col gap-0 overflow-hidden p-0'"
      portal-class="place-items-start justify-items-center pt-[max(24px,calc((var(--dbx-viewport-height)-720px)/2))]"
      :show-close-button="!isCloseBlocked"
      @open-auto-focus="handleOpenAutoFocus"
      @interact-outside="
        (e: Event) => {
          if (blocksImplicitDismiss) e.preventDefault();
        }
      "
      @escape-key-down="
        (e: Event) => {
          if (blocksImplicitDismiss) e.preventDefault();
        }
      "
    >
      <DialogHeader class="shrink-0 border-b py-4 pl-5 pr-12">
        <div class="flex items-center justify-between gap-4">
          <DialogTitle class="flex min-w-0 items-center gap-2">
            <span>{{ t("updates.centerTitle") }}</span>
            <span v-if="totalUpdateCount > 0" class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{{ t("updates.centerAvailable", { count: totalUpdateCount }) }}</span>
          </DialogTitle>
          <Button v-if="hasComponentUpdates" type="button" size="sm" class="h-8 shrink-0" :disabled="props.isUpdatingAll || props.checkingUpdates || props.isDownloadingUpdate || props.isInstallingUpdate || isAnyComponentUpdating" @click="emit('update-all')">
            <Loader2 v-if="props.isUpdatingAll" class="h-3.5 w-3.5 animate-spin" />
            <RefreshCw v-else class="h-3.5 w-3.5" />
            {{ t("updates.updateAll") }}
          </Button>
        </div>
        <!-- "Update all" used to be a bare spinner: no target, no position in the
             queue. Say what is running and how far the batch got. -->
        <div v-if="props.isUpdatingAll" data-update-all-progress class="mt-2.5 space-y-1">
          <div class="flex items-center justify-between gap-3 text-xs text-muted-foreground">
            <span class="truncate">{{ updatingButtonText }}</span>
            <span v-if="updateAllProgress !== null" class="shrink-0 tabular-nums">{{ updateAllProgress }}%</span>
          </div>
          <div class="h-1 w-full overflow-hidden rounded-full bg-muted">
            <div v-if="updateAllProgress !== null" class="h-full rounded-full bg-primary transition-[width] duration-300" :style="{ width: `${updateAllProgress}%` }" />
            <div v-else class="h-full w-1/2 animate-pulse rounded-full bg-primary/70" />
          </div>
        </div>
      </DialogHeader>
      <p v-if="mcpInstallError" role="alert" class="max-h-28 overflow-auto px-5 py-2 text-xs break-words text-destructive">{{ t("settings.mcpInstallFailed") }} · {{ mcpInstallError }}</p>

      <div class="flex min-h-0 flex-auto flex-col">
        <div v-if="tabs.length" class="shrink-0 px-5 pb-2.5 pt-1.5">
          <div role="tablist" :aria-label="t('updates.centerTitle')" class="inline-flex h-9 w-full items-center gap-1 overflow-x-auto">
            <button
              v-for="tab in tabs"
              :key="tab.id"
              type="button"
              role="tab"
              :aria-selected="selectedTab === tab.id"
              :data-state="selectedTab === tab.id ? 'active' : 'inactive'"
              :data-update-tab="tab.id"
              class="relative inline-flex h-full select-none items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors after:absolute after:inset-x-2.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground after:opacity-0 after:transition-opacity hover:text-foreground focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
              :class="selectedTab === tab.id ? 'text-foreground after:opacity-100' : 'text-foreground/60'"
              @click="selectTab(tab.id)"
            >
              <span>{{ tab.label }}</span>
              <span v-if="tab.count > 0" class="rounded-full bg-foreground/10 px-1.5 text-[11px]">{{ tab.count }}</span>
            </button>
          </div>
        </div>

        <div :key="selectedTab" data-update-scroll-region class="min-h-0 flex-auto overflow-auto px-5 py-4 text-sm">
          <ChangelogPanel v-if="selectedTab === 'changelog'" :checking-updates="checkingUpdates || isInstallingUpdate" @check-updates="emit('check-updates')" />
          <template v-else-if="selectedTab === 'app'">
            <div class="space-y-3">
              <div v-if="updateInfo?.channel === 'beta'" class="inline-flex rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                {{ t("updates.betaChannelBadge") }}
              </div>
              <p v-if="stableDowngradeBlocked" class="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                {{ t("updates.stableDowngradeBlocked") }}
              </p>
              <p v-if="updateInfo?.update_available">
                {{
                  t("updates.availableMessage", {
                    current: displayAppVersion(updateInfo.current_version),
                    latest: updateInfo.latest_version,
                  })
                }}
              </p>
              <p v-else-if="!checkingUpdates && !isDownloadingUpdate && !updateDownloaded && !updateReady && (ignoredReleaseVersion || dialogAppUpdateStatus === 'upToDate')" class="text-muted-foreground">
                <template v-if="ignoredReleaseVersion">
                  {{ t("updates.versionIgnored", { version: ignoredReleaseVersion }) }}
                  <button type="button" data-update-restore-ignored class="text-primary underline underline-offset-2 hover:text-primary/80" :disabled="isIgnoringUpdate" @click="emit('restore-ignored-version')">
                    {{ t("updates.restoreIgnoredVersion") }}
                  </button>
                </template>
                <template v-else>{{ updateCheckMessage || t("updates.upToDate", { version: displayAppVersion(updateInfo?.current_version || "") }) }}</template>
              </p>
              <div
                v-if="updateInfo?.update_available && updateInfo.release_notes"
                class="max-h-64 overflow-auto rounded-md border bg-muted/30 p-3 text-xs [&_h1]:mb-1 [&_h1]:text-sm [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:text-xs [&_h3]:font-semibold [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-4 [&_p]:my-1 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-4 [&_li]:my-0.5 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-[11px] [&_a]:text-primary [&_a]:underline"
                v-html="renderedNotes"
                @click="handleReleaseNotesClick"
              />
              <p v-if="!isDesktop && updateInfo?.update_available" class="text-xs text-muted-foreground">
                {{ t("updates.dockerUsersRun") }}
                <code class="rounded bg-muted px-1 py-0.5 text-[11px]">docker compose pull && docker compose up -d</code>
                {{ t("updates.toUpdate") }}
              </p>
              <p v-if="isDesktop && updateInfo?.update_available && updateInfo.portable_mode && !updateInfo.manual_update_only" class="text-xs text-muted-foreground">
                {{ t("updates.portableAutomaticUpdate") }}
              </p>
              <p v-if="isDesktop && updateInfo?.update_available && updateInfo.manual_update_only" class="text-xs text-muted-foreground">
                {{ t("updates.windows7ManualUpdate") }}
              </p>
              <div v-if="isDesktop && updateInfo?.update_available && scoopAppUpdate" data-update-scoop-blocked class="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <span class="min-w-0 flex-1">{{ t("settings.scoopAppUpdateBlocked") }}</span>
                <code class="rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11px]">{{ SCOOP_APP_UPDATE_COMMAND }}</code>
                <Button type="button" variant="outline" size="icon-xs" :title="t('common.copy')" :aria-label="t('common.copy')" @click="copyScoopCommand">
                  <CheckCircle2 v-if="scoopCommandCopied" class="size-3.5 text-emerald-500" />
                  <Copy v-else class="size-3.5" />
                </Button>
              </div>
              <div v-if="updateInstallSourceKnown && canDownloadAndInstallUpdate(updateInfo, isDesktop) && activeTaskCount > 0" role="alert" class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" />
                <span>{{ t("updates.activeTasksBlockUpdate", { count: activeTaskCount }) }}</span>
              </div>
            </div>
            <p v-if="checkingUpdates" class="mt-3 flex items-center gap-2 text-muted-foreground">
              <Loader2 class="h-4 w-4 animate-spin" />
              {{ t("updates.checking") }}
            </p>
            <p v-if="updateDownloaded && !isInstallingUpdate" class="mt-3">{{ t("updates.downloadedReady", { version: updateDownloadedVersion || updateInfo?.latest_version }) }}</p>
            <p v-if="updateCheckFailed" role="alert" class="mt-3 text-destructive">{{ updateCheckMessage }}</p>

            <div v-if="olderReleases.length || historyError" data-update-history class="mt-4 border-t pt-3">
              <button type="button" class="flex w-full items-center justify-between gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground" @click="toggleOlderReleases">
                <span>{{ t("updates.historyTab") }}</span>
                <ChevronDown class="h-3.5 w-3.5 shrink-0 transition-transform" :class="olderReleasesExpanded ? 'rotate-180' : ''" />
              </button>
              <div v-if="olderReleasesExpanded" class="mt-2 space-y-2">
                <p class="text-xs text-muted-foreground">{{ t("updates.historyHint") }}</p>
                <div v-if="historyLoading && !visibleOlderReleases.length" class="flex items-center justify-center gap-2 py-6 text-muted-foreground">
                  <Loader2 class="h-4 w-4 animate-spin" />
                  {{ t("updates.checking") }}
                </div>
                <div v-else-if="historyError" role="alert" class="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-destructive">
                  {{ t("updates.historyLoadFailed") }}
                </div>
                <template v-else>
                  <div class="divide-y overflow-hidden rounded-md border">
                    <div v-for="release in visibleOlderReleases" :key="release.tag" class="flex items-center justify-between gap-4 px-3 py-2">
                      <span class="min-w-0 truncate font-medium">{{ release.tag }}</span>
                      <span class="flex shrink-0 items-center gap-3">
                        <span class="text-xs text-muted-foreground">{{ t("updates.historyPublishedOn", { date: formatOlderReleaseDate(release.date) }) }}</span>
                        <Button variant="outline" class="shrink-0" @click="openOlderReleasePage(release.tag)">{{ t("updates.openRelease") }}</Button>
                      </span>
                    </div>
                  </div>
                  <Button v-if="hasMoreOlderReleases" variant="ghost" class="w-full" @click="showMoreOlderReleases">{{ t("updates.historyLoadMore") }}</Button>
                </template>
              </div>
            </div>
          </template>

          <template v-else>
            <div v-if="componentUpdatesLoading && !selectedCategoryHasUpdate" class="flex items-center justify-center gap-2 py-12 text-muted-foreground">
              <Loader2 class="h-4 w-4 animate-spin" />
              {{ t("updates.checking") }}
            </div>
            <div v-else class="space-y-2">
              <div v-if="componentUpdatesError" class="mb-3 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-destructive">
                <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" />
                <span>{{ componentUpdatesError }}</span>
              </div>
              <template v-if="selectedTab === 'drivers'">
                <div v-if="driverUpdates.length" class="divide-y overflow-hidden rounded-md border">
                  <div v-for="driver in driverUpdates" :key="driver.db_type" data-update-entry class="flex items-center justify-between gap-4 px-3 py-2">
                    <span class="min-w-0 truncate font-medium">{{ driver.label }}</span>
                    <span class="flex shrink-0 items-center gap-3">
                      <span class="text-xs tabular-nums text-muted-foreground">{{ driver.installed_version || driver.version }} → {{ driver.version }}</span>
                      <DriverInstallProgressCircle v-if="isDriverProgressActive(driver.db_type)" :percent="getDriverProgressPercent(driver.db_type)" :title="getDriverProgressTitle(driver.db_type)" />
                      <span v-else class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{{ t("settings.updateAvailable") }}</span>
                    </span>
                  </div>
                </div>
              </template>

              <template v-else-if="selectedTab === 'jdbc' && jdbcUpdate?.update_available">
                <div class="divide-y overflow-hidden rounded-md border">
                  <div data-update-entry class="flex items-center justify-between gap-4 px-3 py-2">
                    <span class="min-w-0 truncate font-medium">{{ t("settings.updateJdbc") }}</span>
                    <span class="flex shrink-0 items-center gap-3">
                      <span class="text-xs tabular-nums text-muted-foreground">{{ jdbcUpdate.version || t("updates.notInstalled") }} → {{ jdbcUpdate.latest_version || t("settings.updateAvailable") }}</span>
                      <span class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{{ t("settings.updateAvailable") }}</span>
                    </span>
                  </div>
                </div>
              </template>

              <template v-else-if="selectedTab === 'mcp' && mcpAvailable && mcpUpdate">
                <div class="divide-y overflow-hidden rounded-md border">
                  <div data-update-entry class="flex items-center justify-between gap-4 px-3 py-2">
                    <span class="min-w-0 truncate font-medium">{{ t("settings.updateMcp") }}</span>
                    <span class="flex shrink-0 items-center gap-3">
                      <span class="text-xs tabular-nums text-muted-foreground">{{ mcpUpdate.current_version || t("updates.notInstalled") }} → {{ mcpUpdate.latest_version || t("settings.updateAvailable") }}</span>
                      <span class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{{ t("settings.updateAvailable") }}</span>
                    </span>
                  </div>
                  <p v-if="mcpUpdate.installation_source === 'scoop'" class="px-3 py-2 text-xs text-muted-foreground">{{ t("updates.scoopMcpUpdateBlocked", { command: mcpUpdate.update_command }) }}</p>
                </div>
              </template>

              <template v-else-if="selectedTab === 'plugins'">
                <div class="divide-y overflow-hidden rounded-md border">
                  <div v-for="plugin in pluginUpdates" :key="plugin.key" data-update-entry class="px-3 py-2">
                    <div class="flex items-center justify-between gap-4">
                      <span class="min-w-0 truncate font-medium">{{ plugin.name }}</span>
                      <span class="flex shrink-0 items-center gap-3">
                        <span class="text-xs tabular-nums text-muted-foreground">{{ plugin.installed?.manifest.version || t("updates.notInstalled") }} → {{ plugin.plugin.latestVersion }}</span>
                        <span class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{{ t("settings.updateAvailable") }}</span>
                      </span>
                    </div>
                    <!-- "Update all" deliberately skips a changed source: the user has to confirm it in
                         the Plugin Center, so say so instead of leaving an item that never updates. -->
                    <div v-if="pluginSourceChange(plugin)" class="mt-1 text-xs text-amber-600 dark:text-amber-400">{{ t("pluginPlatform.updateSourceChangeRequired") }}</div>
                  </div>
                </div>
              </template>

              <div v-if="!selectedCategoryHasUpdate" class="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
                <CheckCircle2 class="h-6 w-6 text-emerald-500" />
                {{ t("settings.upToDate") }}
              </div>
            </div>
          </template>
        </div>

        <DialogFooter v-if="selectedTab === 'app'" data-update-footer class="mx-0 mb-0 flex-row flex-wrap items-center gap-x-2 gap-y-1.5 min-w-0 shrink-0 rounded-none border-t px-[22px] pb-2.5 pt-2.5 justify-end sm:gap-1">
          <div v-if="isDownloadingUpdate && downloadStatus" data-download-status role="status" class="flex min-w-0 basis-full items-center gap-1.5 text-xs tabular-nums" :class="downloadRoute?.retry || downloadRoute?.fallback_from ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground'">
            <RefreshCw v-if="downloadRoute?.retry" class="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            <AlertTriangle v-else-if="downloadRoute?.fallback_from" class="size-3.5 shrink-0" aria-hidden="true" />
            {{ downloadStatus }}
          </div>
          <div v-if="!updateReady && !isInstallingUpdate && !updateDownloaded && (updateInfo?.update_available || updateCheckFailed)" class="flex flex-none items-center gap-1.5 whitespace-nowrap self-start sm:mr-auto sm:self-center">
            <span class="text-xs text-muted-foreground">{{ t("updates.source") }}</span>
            <Select :model-value="updateDownloadSource" :disabled="checkingUpdates || isIgnoringUpdate" @update:model-value="(value) => value && emit('change-download-source', value as UpdateDownloadSource)">
              <SelectTrigger class="h-8 w-[124px] shrink-0 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="official">{{ t("updates.sourceOfficial") }}</SelectItem>
                <SelectItem value="cnb">{{ t("updates.sourceCnb") }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <template v-if="hasAppUpdate">
            <div v-if="updateInfo?.update_available" class="flex min-w-0 flex-wrap items-center gap-1 sm:justify-end">
              <Button v-if="canIgnoreVersion" variant="ghost" class="shrink-0 px-2" :disabled="isIgnoringUpdate" @click="emit('ignore-version')">
                <Loader2 v-if="isIgnoringUpdate" class="h-4 w-4 animate-spin" />
                {{ t("updates.ignoreVersion") }}
              </Button>
              <Button variant="outline" class="shrink-0 px-2" @click="emit('open-latest-release')">{{ t("updates.openRelease") }}</Button>
            </div>
            <template v-if="isDownloadingUpdate || (updateInstallSourceKnown && canDownloadAndInstallUpdate(updateInfo, isDesktop)) || updateDownloaded || updateReady">
              <Button v-if="updateReady" class="shrink-0" :disabled="activeTaskCount > 0 || isIgnoringUpdate || isUpdatingAll" @click="emit('restart')">{{ t("updates.restart") }}</Button>
              <Button v-else-if="isInstallingUpdate" class="shrink-0" disabled>
                <Loader2 class="h-4 w-4 animate-spin" />
                {{ t(isPreparingUpdate ? "updates.preparing" : "updates.installing") }}
              </Button>
              <div v-else-if="isDownloadingUpdate" data-download-progress-group class="flex h-8 min-w-0 max-w-md grow basis-56 items-center gap-2 rounded-md border border-border bg-transparent pl-2.5 pr-1 dark:border-input">
                <Download class="size-4 shrink-0 text-primary" aria-hidden="true" />
                <span data-download-progress-label class="min-w-0 truncate text-xs font-medium" :title="downloadVersion ?? updateInfo?.latest_version">{{ downloadVersion ?? updateInfo?.latest_version }}</span>
                <div class="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-muted" role="progressbar" :aria-label="t('updates.downloadInBackground')" :aria-valuenow="downloadProgress ?? undefined">
                  <div v-if="downloadProgressWidth !== null" data-download-progress-fill class="h-full rounded-full bg-primary motion-safe:transition-[width] motion-safe:duration-200" :style="{ width: `${downloadProgressWidth}%` }" />
                  <div v-else data-download-progress-indeterminate class="h-full w-1/2 rounded-full bg-primary/70 motion-safe:animate-pulse" />
                </div>
                <span data-download-progress-value class="w-8 shrink-0 text-right text-xs font-medium tabular-nums" aria-hidden="true">{{ downloadProgress === null ? "—" : `${downloadProgress}%` }}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-download-cancel
                  class="text-muted-foreground hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/10"
                  :aria-label="t('updates.cancelDownload')"
                  :title="t('updates.cancelDownload')"
                  @click="emit('cancel-download')"
                >
                  <X class="size-4" aria-hidden="true" />
                </Button>
              </div>
              <Button v-else-if="updateDownloaded" class="shrink-0" :disabled="activeTaskCount > 0 || isIgnoringUpdate || isUpdatingAll" @click="emit('install-downloaded')">{{ t("updates.restartAndUpdate") }}</Button>
              <Button v-else-if="!checkingUpdates && updateInstallSourceKnown" class="shrink-0 px-2" :disabled="isIgnoringUpdate" @click="emit('download-in-background')">{{ t(updateCheckFailed ? "updates.retryDownload" : "updates.downloadInBackground") }}</Button>
            </template>
          </template>
          <template v-else>
            <div class="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
              <Button v-if="updateCheckMessage" class="shrink-0" @click="emit('open-latest-release')">{{ t("updates.openRelease") }}</Button>
            </div>
          </template>
        </DialogFooter>

        <DialogFooter v-else-if="selectedCategory" data-update-footer class="mx-0 mb-0 min-w-0 shrink-0 rounded-none border-t px-[22px] pb-2.5 pt-2.5 sm:items-center sm:justify-end">
          <template v-if="isAnyComponentUpdating">
            <Button variant="ghost" class="shrink-0" @click="handleOpenChange(false)">{{ t("updates.updateInBackground") }}</Button>
            <Button class="shrink-0" disabled>
              <Loader2 class="h-4 w-4 animate-spin" />
              {{ updatingButtonText }}
            </Button>
          </template>
          <Button v-else-if="selectedCategory" :disabled="!selectedCategoryHasUpdate || (selectedTab === 'mcp' && mcpUpdate?.installation_source === 'scoop') || isInstallingUpdate || isUpdatingAll" @click="emit('install-component-updates', selectedCategory)">
            {{ t("updates.updateNow") }}
          </Button>
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>
</template>
