import { computed, onScopeDispose, ref, watch, type ComputedRef } from "vue";
import { useI18n } from "vue-i18n";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { withExternalSqlFileAccess, externalSqlFileContentMatchesBaseline, externalSqlFileMetadataMatches, externalSqlFileVersionWasIgnored } from "@/lib/sql/externalSqlFileChanges";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { externalSqlEditorMaxBytes } from "@/lib/sql/sqlFileOpen";
import type { ExternalSqlFileSnapshot } from "@/lib/backend/tauri";
import type { QueryTab } from "@/types/database";
import { useSqlFileWatch } from "@/composables/useSqlFileWatch";
import { sqlFileParentPath } from "@/lib/sqlFile/sqlFileOrder";

export type ExternalSqlFilePromptDecision = "load" | "keep" | "overwrite" | "recreate" | "saveAs" | "close" | "cancel";

export type ExternalSqlFilePrompt =
  | {
      kind: "modified";
      context: "reload" | "save";
      tabId: string;
      path: string;
      dirty: boolean;
      snapshot: ExternalSqlFileSnapshot;
    }
  | {
      kind: "deleted";
      context: "reload" | "save";
      tabId: string;
      path: string;
      dirty: boolean;
    };

type DetectedExternalSqlFileChange =
  | {
      kind: "modified";
      tabId: string;
      path: string;
      dirty: boolean;
      snapshot: ExternalSqlFileSnapshot;
    }
  | {
      kind: "deleted";
      tabId: string;
      path: string;
      dirty: boolean;
    };

interface UseExternalSqlFileChangesOptions {
  activeTab: ComputedRef<QueryTab | undefined>;
  recreateFile: (tab: QueryTab) => Promise<boolean>;
  saveAsFile: (tab: QueryTab) => Promise<boolean>;
  closeTab: (tab: QueryTab) => void;
  reportError: (message: string) => void;
}

export interface ExternalSqlFileSavePreparation {
  proceed: boolean;
  expectedContentHash?: string;
  expectedMissing?: boolean;
}

const MISSING_FILE_RECHECK_DELAY_MS = 180;

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function useExternalSqlFileChanges(options: UseExternalSqlFileChangesOptions) {
  const { t } = useI18n();
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();
  const pendingPrompt = ref<ExternalSqlFilePrompt | null>(null);
  const checkingTabIds = new Set<string>();
  let promptResolver: ((decision: ExternalSqlFilePromptDecision) => void) | null = null;
  let checksSuspended = 0;
  let disposed = false;
  let unlistenWindowFocus: (() => void) | undefined;
  let activeCheckRunning = false;
  let recheckActive = false;
  const isCurrentFile = (tab: QueryTab, path: string) => !disposed && tab.externalSqlPath === path && queryStore.tabs.includes(tab);

  const promptOpen = computed(() => pendingPrompt.value !== null);

  async function inspectStableFile(path: string) {
    let status = await api.inspectExternalSqlFile(path);
    if (status.kind === "missing") {
      await delay(MISSING_FILE_RECHECK_DELAY_MS);
      status = await api.inspectExternalSqlFile(path);
    }
    return status;
  }

  async function readStableSnapshot(path: string, encoding?: QueryTab["externalSqlEncoding"]) {
    const maxSizeBytes = externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb);
    try {
      return await api.readExternalSqlFileSnapshot(path, maxSizeBytes, encoding);
    } catch (firstError) {
      await delay(MISSING_FILE_RECHECK_DELAY_MS);
      try {
        return await api.readExternalSqlFileSnapshot(path, maxSizeBytes, encoding);
      } catch {
        throw firstError;
      }
    }
  }

  async function detectChange(tab: QueryTab, forceContentCheck = false): Promise<DetectedExternalSqlFileChange | null> {
    if (!tab.externalSqlPath || !isTauriRuntime() || checkingTabIds.has(tab.id)) return null;
    checkingTabIds.add(tab.id);
    const path = tab.externalSqlPath;
    try {
      const status = await inspectStableFile(path);
      if (!isCurrentFile(tab, path)) return null;
      if (status.kind === "missing") {
        if (!forceContentCheck && tab.externalSqlFileMissing) return null;
        return {
          kind: "deleted",
          tabId: tab.id,
          path,
          dirty: queryStore.isTabDirty(tab),
        };
      }

      if (!forceContentCheck && !tab.externalSqlFileMissing && externalSqlFileMetadataMatches(tab.externalSqlFileVersion, status)) return null;

      const snapshot = await readStableSnapshot(path, tab.externalSqlEncoding);
      if (!isCurrentFile(tab, path)) return null;
      if (externalSqlFileContentMatchesBaseline(tab, snapshot) || (!tab.externalSqlFileVersion && tab.sql === snapshot.content)) {
        queryStore.updateExternalSqlFileVersion(tab.id, snapshot.version);
        return null;
      }
      if (!forceContentCheck && externalSqlFileVersionWasIgnored(tab, snapshot)) return null;

      return {
        kind: "modified",
        tabId: tab.id,
        path,
        dirty: queryStore.isTabDirty(tab),
        snapshot,
      };
    } finally {
      checkingTabIds.delete(tab.id);
    }
  }

  function requestDecision(change: DetectedExternalSqlFileChange, context: ExternalSqlFilePrompt["context"]): Promise<ExternalSqlFilePromptDecision> {
    if (promptResolver) return Promise.resolve("cancel");
    pendingPrompt.value = { ...change, context } as ExternalSqlFilePrompt;
    return new Promise((resolve) => {
      promptResolver = resolve;
    });
  }

  function resolvePrompt(decision: ExternalSqlFilePromptDecision) {
    const resolve = promptResolver;
    promptResolver = null;
    pendingPrompt.value = null;
    resolve?.(decision);
  }

  async function loadLatest(tab: QueryTab) {
    if (!tab.externalSqlPath) return false;
    const path = tab.externalSqlPath;
    try {
      const snapshot = await readStableSnapshot(path, tab.externalSqlEncoding);
      if (!isCurrentFile(tab, path)) return false;
      queryStore.applyExternalSqlFileSnapshot(tab.id, snapshot.content, snapshot.version);
      return true;
    } catch (error: any) {
      options.reportError(t("externalSqlFile.loadFailed", { message: error?.message || String(error) }));
      return false;
    }
  }

  async function handleDeletedDecision(tab: QueryTab, decision: ExternalSqlFilePromptDecision) {
    checksSuspended += 1;
    try {
      if (decision === "recreate") await options.recreateFile(tab);
      else if (decision === "saveAs") await options.saveAsFile(tab);
      else if (decision === "close") options.closeTab(tab);
      else if (decision === "keep") queryStore.acknowledgeExternalSqlFileMissing(tab.id);
    } finally {
      checksSuspended -= 1;
    }
  }

  function replayPendingCheck() {
    if (!recheckActive || disposed || activeCheckRunning || checksSuspended || pendingPrompt.value) return;
    recheckActive = false;
    queueMicrotask(() => void checkActiveFile());
  }

  async function checkActiveFile() {
    if (checksSuspended || pendingPrompt.value || activeCheckRunning) {
      recheckActive = true;
      return;
    }
    const tab = options.activeTab.value;
    if (!tab?.externalSqlPath) return;
    activeCheckRunning = true;
    try {
      // A file notification can arrive before the IPC save response. Wait
      // for the editor baseline, but never hold the queue during a dialog.
      const path = tab.externalSqlPath;
      const change = await withExternalSqlFileAccess(path, async () => {
        if (!isCurrentFile(tab, path) || options.activeTab.value?.id !== tab.id) return null;
        return detectChange(tab);
      });
      if (!change || !isCurrentFile(tab, change.path) || options.activeTab.value?.id !== tab.id) return;
      if (change.kind === "modified" && !queryStore.isTabDirty(tab)) {
        queryStore.applyExternalSqlFileSnapshot(tab.id, change.snapshot.content, change.snapshot.version);
        return;
      }
      const decision = await requestDecision(change, "reload");
      if (!isCurrentFile(tab, change.path)) return;
      if (change.kind === "modified") {
        if (decision === "load") await loadLatest(tab);
        else if (decision === "keep") queryStore.ignoreExternalSqlFileVersion(tab.id, change.snapshot.version);
      } else {
        await handleDeletedDecision(tab, decision);
      }
    } catch (error: any) {
      options.reportError(t("externalSqlFile.checkFailed", { message: error?.message || String(error) }));
    } finally {
      activeCheckRunning = false;
      replayPendingCheck();
    }
  }

  async function saveWithChecks(tab: QueryTab, write: (preparation: ExternalSqlFileSavePreparation) => Promise<"saved" | "retry" | "failed">) {
    const path = tab.externalSqlPath;
    if (!path) return;
    return withExternalSqlFileAccess(path, async () => {
      // Check the baseline *after* an in-flight autosave has acknowledged
      // its version, and keep the queue until write updates that baseline.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (!isCurrentFile(tab, path)) return;
        const preparation = await prepareSave(tab);
        if (!isCurrentFile(tab, path)) return;
        if (!preparation.proceed) return "skipped";
        if ((await write(preparation)) !== "retry") return;
      }
      options.reportError(t("externalSqlFile.checkFailed", { message: t("externalSqlFile.changedAgain") }));
    });
  }

  async function prepareSave(tab: QueryTab): Promise<ExternalSqlFileSavePreparation> {
    if (!tab.externalSqlPath) return { proceed: true };
    checksSuspended += 1;
    try {
      const change = await detectChange(tab, true);
      if (!change) {
        return {
          proceed: true,
          expectedContentHash: tab.externalSqlFileVersion?.contentHash,
        };
      }

      const decision = await requestDecision(change, "save");
      if (change.kind === "modified") {
        if (decision === "overwrite") {
          return {
            proceed: true,
            expectedContentHash: change.snapshot.version.contentHash,
          };
        }
        if (decision === "load") await loadLatest(tab);
        return { proceed: false };
      }

      if (decision === "recreate") return { proceed: true, expectedMissing: true };
      await handleDeletedDecision(tab, decision);
      return { proceed: false };
    } catch (error: any) {
      options.reportError(t("externalSqlFile.checkFailed", { message: error?.message || String(error) }));
      return { proceed: false };
    } finally {
      checksSuspended -= 1;
      // A tab switch during confirmation may be its only notification.
      // Same-file checks still queue behind the save and its acknowledgement.
      replayPendingCheck();
    }
  }

  watch(
    () => [options.activeTab.value?.id, options.activeTab.value?.externalSqlPath],
    () => {
      if (!disposed) void checkActiveFile();
    },
    { flush: "post", immediate: true },
  );

  useSqlFileWatch(() => {
    const path = options.activeTab.value?.externalSqlPath;
    return path ? [{ path: sqlFileParentPath(path), recursive: false }] : [];
  }, checkActiveFile);

  if (isTauriRuntime()) {
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onFocusChanged(({ payload }) => {
          if (payload && !disposed) void checkActiveFile();
        }),
      )
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenWindowFocus = unlisten;
      })
      .catch(() => {});
  }

  onScopeDispose(() => {
    disposed = true;
    unlistenWindowFocus?.();
    promptResolver?.("cancel");
    promptResolver = null;
  });

  return {
    pendingPrompt,
    promptOpen,
    resolvePrompt,
    checkActiveFile,
    saveWithChecks,
  };
}
