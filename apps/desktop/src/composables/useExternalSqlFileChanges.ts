import { computed, onScopeDispose, ref, watch, type ComputedRef } from "vue";
import { useI18n } from "vue-i18n";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { externalSqlFileContentMatchesBaseline, externalSqlFileMetadataMatches, externalSqlFileVersionWasIgnored } from "@/lib/sql/externalSqlFileChanges";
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
  const isCurrentFile = (tab: QueryTab, path: string) => !disposed && tab.externalSqlPath === path && queryStore.tabs.some((candidate) => candidate.id === tab.id && candidate.externalSqlPath === path);
  const isCurrentFolderEntry = (tab: QueryTab, target: NonNullable<QueryTab["externalSqlFolderEntry"]>) =>
    !disposed &&
    queryStore.tabs.some(
      (candidate) =>
        candidate.id === tab.id &&
        candidate.externalSqlFolderEntry?.pluginId === target.pluginId &&
        candidate.externalSqlFolderEntry.folderHandleId === target.folderHandleId &&
        candidate.externalSqlFolderEntry.relativePath === target.relativePath,
    );
  const isCurrentChange = (tab: QueryTab, path: string) => (tab.externalSqlFolderEntry ? isCurrentFolderEntry(tab, tab.externalSqlFolderEntry) : isCurrentFile(tab, path));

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

  async function inspectGrantedFolderEntry(tab: QueryTab) {
    const target = tab.externalSqlFolderEntry;
    if (!target) return { kind: "missing" as const };
    let status = await api.inspectPluginLocalFolderEditorEntry(target.pluginId, target.folderHandleId, target.relativePath);
    if (status.kind === "missing") {
      await delay(MISSING_FILE_RECHECK_DELAY_MS);
      status = await api.inspectPluginLocalFolderEditorEntry(target.pluginId, target.folderHandleId, target.relativePath);
    }
    return status;
  }

  async function readGrantedFolderSnapshot(tab: QueryTab): Promise<ExternalSqlFileSnapshot> {
    const target = tab.externalSqlFolderEntry;
    if (!target) throw new Error("missing granted folder target");
    const maxSizeBytes = externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb);
    const entry = await api.readPluginLocalFolderEditorEntry(target.pluginId, target.folderHandleId, target.relativePath, maxSizeBytes, tab.externalSqlEncoding);
    return { content: entry.content, version: entry.version, encoding: entry.encoding };
  }

  async function detectChange(tab: QueryTab, forceContentCheck = false): Promise<DetectedExternalSqlFileChange | null> {
    if (!tab.externalSqlPath || !isTauriRuntime() || checkingTabIds.has(tab.id)) return null;
    checkingTabIds.add(tab.id);
    const path = tab.externalSqlPath;
    try {
      if (tab.externalSqlFolderEntry) {
        const target = tab.externalSqlFolderEntry;
        const status = await inspectGrantedFolderEntry(tab);
        if (!isCurrentFolderEntry(tab, target)) return null;
        if (status.kind === "missing") {
          if (!forceContentCheck && tab.externalSqlFileMissing) return null;
          return { kind: "deleted", tabId: tab.id, path, dirty: queryStore.isTabDirty(tab) };
        }
        if (!forceContentCheck && !tab.externalSqlFileMissing && externalSqlFileMetadataMatches(tab.externalSqlFileVersion, status)) return null;
        let snapshot: ExternalSqlFileSnapshot;
        try {
          snapshot = await readGrantedFolderSnapshot(tab);
        } catch (error) {
          const latestStatus = await inspectGrantedFolderEntry(tab);
          if (latestStatus.kind === "missing") {
            return { kind: "deleted", tabId: tab.id, path, dirty: queryStore.isTabDirty(tab) };
          }
          throw error;
        }
        if (!isCurrentFolderEntry(tab, target)) return null;
        if (externalSqlFileContentMatchesBaseline(tab, snapshot) || (!tab.externalSqlFileVersion && tab.sql === snapshot.content)) {
          queryStore.updateExternalSqlFileVersion(tab.id, snapshot.version);
          return null;
        }
        if (!forceContentCheck && externalSqlFileVersionWasIgnored(tab, snapshot)) return null;
        return { kind: "modified", tabId: tab.id, path, dirty: queryStore.isTabDirty(tab), snapshot };
      }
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
      if (tab.externalSqlFolderEntry) {
        const target = tab.externalSqlFolderEntry;
        const snapshot = await readGrantedFolderSnapshot(tab);
        if (!isCurrentFolderEntry(tab, target)) return false;
        queryStore.applyExternalSqlFileSnapshot(tab.id, snapshot.content, snapshot.version);
        return true;
      }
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

  async function checkActiveFile() {
    if (checksSuspended || pendingPrompt.value || activeCheckRunning) {
      recheckActive = true;
      return;
    }
    const tab = options.activeTab.value;
    if (!tab?.externalSqlPath) return;
    activeCheckRunning = true;
    try {
      const change = await detectChange(tab);
      if (!change || !isCurrentChange(tab, change.path) || options.activeTab.value?.id !== tab.id) return;
      if (change.kind === "modified" && !queryStore.isTabDirty(tab)) {
        queryStore.applyExternalSqlFileSnapshot(tab.id, change.snapshot.content, change.snapshot.version);
        return;
      }
      const decision = await requestDecision(change, "reload");
      if (!isCurrentChange(tab, change.path)) return;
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
      if (recheckActive && !disposed && !checksSuspended && !pendingPrompt.value) {
        recheckActive = false;
        queueMicrotask(() => void checkActiveFile());
      }
    }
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
    const active = options.activeTab.value;
    if (active?.externalSqlFolderEntry) return [];
    const path = active?.externalSqlPath;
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
    prepareSave,
  };
}
