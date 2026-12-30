import { onMounted, onUnmounted } from "vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { appendDebugLog } from "@/lib/backend/debugLog";
import { initializeSnippetSyncId, snippetPassphraseStatus, snippetSyncSettings, snippetSyncUpload, snippetTokenStatus, type SyncSelection, type SnippetSyncConfig, type SnippetSyncSummary } from "@/lib/backend/api";
import {
  isSnippetAutoUploadProtected,
  markSnippetAutoUploadProtected,
  readSnippetAutoUploadConfig,
  readSnippetAutoUploadSelection,
  readSnippetRemoteContentHash,
  SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
  type SnippetAutoUploadConfig,
  withSnippetSyncLock,
  writeSnippetAutoUploadFields,
  writeSnippetLastSuccessfulUpload,
  writeSnippetRemoteContentHash,
} from "@/lib/cloudSync/snippetAutoUploadConfig";

// Capture the destination before the manual request. A response can advance
// that snippet's version, but only the current snippet owns the instance switch.
export function prepareManualSnippetSync({ provider, instanceUrl, snippetId, replaceLegacySnippet }: SnippetSyncConfig, currentAccount: () => SnippetSyncConfig) {
  const readSourceHash = () => (snippetId ? readSnippetRemoteContentHash(provider, instanceUrl, snippetId) : undefined);
  const baseline = readSourceHash();
  return async (summary: SnippetSyncSummary, fallbackSecretsPresent: boolean) => {
    const id = summary.snippetId;
    if (summary.provider !== provider || !id) return false;
    // Migration creates a new snippet from the remote legacy snapshot. Both
    // backends persist the replacement and pending cleanup before returning.
    if (replaceLegacySnippet) {
      if (!snippetId || id === snippetId) return false;
    } else if (snippetId && id !== snippetId) return false;
    const hasSecrets = summary.encryptedSecretsPresent ?? fallbackSecretsPresent;
    // Another window can change the saved ID without changing this dialog.
    // Only migration has already persisted its new ID at this point.
    const saved = await snippetSyncSettings(provider, instanceUrl).catch(() => undefined);
    const expectedSavedId = replaceLegacySnippet ? id : snippetId;
    const readHash = () => readSnippetRemoteContentHash(provider, instanceUrl, id);
    const isCurrent = (active: SnippetAutoUploadConfig) => {
      const current = currentAccount();
      return current.provider === provider && current.instanceUrl === instanceUrl && current.snippetId === snippetId && active.provider === provider && active.instanceUrl === instanceUrl;
    };
    let savedIdMatches = saved ? (saved.snippetId?.trim() || undefined) === expectedSavedId : !!replaceLegacySnippet;
    if (!snippetId && savedIdMatches) {
      // Another window can fill the empty slot after the settings read.
      // Only the winner may adopt the new ID and authorize its export selection.
      savedIdMatches = isCurrent(readSnippetAutoUploadConfig()) && !readHash() && (await initializeSnippetSyncId(provider, id, instanceUrl).catch(() => false));
    }
    const active = readSnippetAutoUploadConfig();
    const selected = savedIdMatches && isCurrent(active);
    if (readSourceHash() !== baseline || (id !== snippetId && readHash())) return false;
    // A new baseline authorizes the next timer run. If the saved target cannot
    // be verified, it might use an old export selection. Protected versions are
    // still recorded because their marker blocks automatic uploads.
    if (!hasSecrets && (!saved || (id !== snippetId && !selected))) return selected;
    writeSnippetRemoteContentHash(provider, instanceUrl, id, summary.remoteContentHash);
    const protectedHash = hasSecrets && readHash() === summary.remoteContentHash ? summary.remoteContentHash : undefined;
    if (protectedHash) markSnippetAutoUploadProtected(provider, instanceUrl, id, protectedHash);
    if (selected && saved && active.enabled && (replaceLegacySnippet || protectedHash)) writeSnippetAutoUploadFields(provider, instanceUrl, { enabled: false, intervalMinutes: active.intervalMinutes });
    return selected;
  };
}

// Pin the target before displaying the export selection so an account change
// cannot redirect a pending upload. Existing encrypted backups remain protected.
export async function snippetShortcutTarget() {
  const { provider, instanceUrl } = readSnippetAutoUploadConfig();
  const { snippetId: id } = await snippetSyncSettings(provider, instanceUrl);
  const snippetId = id?.trim();
  if (!snippetId || isSnippetAutoUploadProtected(provider, instanceUrl, snippetId)) return;
  const hash = readSnippetRemoteContentHash(provider, instanceUrl, snippetId);
  if (!hash) return;
  const account = { provider, instanceUrl, snippetId };
  const [token, password] = await Promise.all([snippetTokenStatus(account), snippetPassphraseStatus(account)]);
  if (token.hasSavedToken && password.hasSavedPassphrase) return { ...account, hash };
}

type ShortcutTarget = NonNullable<Awaited<ReturnType<typeof snippetShortcutTarget>>>;

export function useSnippetAutoUpload() {
  const settingsStore = useSettingsStore();
  let timer: ReturnType<typeof window.setInterval> | undefined;
  let uploading = false;

  function clearTimer() {
    if (!timer) return;
    window.clearInterval(timer);
    timer = undefined;
  }

  function schedule() {
    clearTimer();
    const config = readSnippetAutoUploadConfig();
    if (!config.enabled) return;
    timer = window.setInterval(() => {
      void runAutoUpload();
    }, config.intervalMinutes * 60_000);
  }

  async function runAutoUpload(shortcut?: { target: ShortcutTarget; selection: SyncSelection }) {
    const { provider, instanceUrl, enabled } = readSnippetAutoUploadConfig();
    if (uploading || (!enabled && !shortcut)) return;
    if (shortcut && (shortcut.target.provider !== provider || shortcut.target.instanceUrl !== instanceUrl || shortcut.selection.includeSecrets || shortcut.selection.syncCredentials)) return;
    uploading = true;
    const isActive = () => {
      const current = readSnippetAutoUploadConfig();
      return (shortcut || current.enabled) && current.provider === provider && current.instanceUrl === instanceUrl;
    };
    const pause = () => writeSnippetAutoUploadFields(provider, instanceUrl, { enabled: false, intervalMinutes: readSnippetAutoUploadConfig().intervalMinutes });
    try {
      return await withSnippetSyncLock(async () => {
        if (!isActive()) return;
        const settings = await snippetSyncSettings(provider, instanceUrl);
        if (!isActive()) return;
        const snippetId = settings.snippetId?.trim();
        const readBaseline = () => (snippetId ? readSnippetRemoteContentHash(provider, instanceUrl, snippetId) : undefined);
        const remoteContentHash = readBaseline();
        if (shortcut && (snippetId !== shortcut.target.snippetId || remoteContentHash !== shortcut.target.hash)) return;
        // The switch belongs to the instance. A different snippet or a newer
        // baseline can take its place during any of these async calls.
        const stillCurrent = async () => {
          if (!isActive()) return false;
          const current = await snippetSyncSettings(provider, instanceUrl);
          return isActive() && current.snippetId?.trim() === snippetId && readBaseline() === remoteContentHash;
        };
        if (!snippetId || !remoteContentHash) {
          if (!(await stillCurrent())) return;
          pause();
          appendDebugLog("error", "[DBX][snippet:auto-upload:paused]", "A manual upload or download is required before automatic uploads can start.");
          return;
        }

        if (isSnippetAutoUploadProtected(provider, instanceUrl, snippetId)) {
          if (await stillCurrent()) pause();
          return;
        }
        const account = { provider, instanceUrl, snippetId };
        const [tokenStatus, passphraseStatus] = await Promise.all([snippetTokenStatus(account), snippetPassphraseStatus(account)]);
        if (!(await stillCurrent())) return;
        if (!tokenStatus.hasSavedToken || !passphraseStatus.hasSavedPassphrase) {
          pause();
          appendDebugLog("error", "[DBX][snippet:auto-upload:paused]", "A saved snippet token and encryption password are required for automatic uploads.");
          return;
        }

        let summary;
        try {
          summary = await snippetSyncUpload(account, settingsStore.editorSettings, undefined, false, undefined, shortcut?.selection ?? readSnippetAutoUploadSelection(provider, instanceUrl), remoteContentHash, true);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const protectedSnapshot = message.includes("Automatic upload is paused because this snippet includes encrypted credentials");
          const needsManualSync = protectedSnapshot || message.includes("remote snippet changed since this device last synchronized") || message.includes("legacy unencrypted") || message.includes("failed with HTTP 404") || message.includes("Snippet does not contain");
          if (needsManualSync) {
            // A failed settings read cannot authorize pausing the instance. Keep
            // the provider's error and the evidence for this exact version.
            const current = await stillCurrent().catch(() => undefined);
            if (protectedSnapshot && (current || (current === undefined && readBaseline() === remoteContentHash))) markSnippetAutoUploadProtected(provider, instanceUrl, snippetId, remoteContentHash);
            if (current) pause();
          }
          throw error;
        }
        // A successful upload advances the original snippet even if the user
        // switched away. Never overwrite a newer baseline from another window.
        if (summary.snippetId !== snippetId || readBaseline() !== remoteContentHash) return;
        if (!summary.remoteContentHash) {
          if (!(await stillCurrent())) return;
          pause();
          appendDebugLog("error", "[DBX][snippet:auto-upload:paused]", "The provider did not return a remote content hash.");
          return;
        }
        writeSnippetRemoteContentHash(provider, instanceUrl, snippetId, summary.remoteContentHash);
        if (!summary.unchanged) writeSnippetLastSuccessfulUpload(provider, instanceUrl, snippetId);
        appendDebugLog("info", "[DBX][snippet:auto-upload:success]", {
          provider,
          snippetId,
          bytes: summary.bytes,
          unchanged: summary.unchanged,
          exportedAt: summary.exportedAt,
        });
        return shortcut ? summary : undefined;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendDebugLog("error", "[DBX][snippet:auto-upload:error]", { provider, message });
      if (shortcut) throw error;
    } finally {
      uploading = false;
    }
  }

  onMounted(() => {
    schedule();
    window.addEventListener(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT, schedule);
    window.addEventListener("storage", schedule);
  });

  onUnmounted(() => {
    clearTimer();
    window.removeEventListener(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT, schedule);
    window.removeEventListener("storage", schedule);
  });

  return {
    scheduleSnippetAutoUpload: schedule,
    runSnippetAutoUpload: () => runAutoUpload(),
    uploadSelectedSnippet: (target: ShortcutTarget, selection: SyncSelection) => runAutoUpload({ target, selection }),
  };
}
