import type { SnippetProvider, SyncSelection } from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";

export const SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT = "dbx:snippet-auto-upload-config-changed";
export const SNIPPET_VERSION_CHANGED_EVENT = "dbx:snippet-version-changed";
export const SNIPPET_LAST_UPLOAD_CHANGED_EVENT = "dbx:snippet-last-upload-changed";
export const SNIPPET_AUTO_UPLOAD_SELECTION_STORAGE_KEY_PREFIX = "dbx-snippet-auto-upload-selection-";
const SNIPPET_LAST_UPLOAD_STORAGE_KEY_PREFIX = "dbx-snippet-last-upload-";
export const DEFAULT_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES = 30;
export const MAX_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES = 1440;

let snippetSyncQueue: Promise<void> = Promise.resolve();

export async function withSnippetSyncLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = snippetSyncQueue;
  let release!: () => void;
  snippetSyncQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

export interface SnippetAutoUploadConfig {
  provider: SnippetProvider;
  instanceUrl?: string;
  enabled: boolean;
  intervalMinutes: number;
}

function normalizedProvider(value: string | null): SnippetProvider {
  return value === "gitee" || value === "gitlab" ? value : "github";
}

export function normalizedSnippetAutoUploadInterval(value: unknown): number {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
    return DEFAULT_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES;
  }
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return DEFAULT_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES;
  return Math.max(1, Math.min(MAX_SNIPPET_AUTO_UPLOAD_INTERVAL_MINUTES, Math.round(numberValue)));
}

function snippetScope(provider: SnippetProvider, instanceUrl?: string): string {
  const scope = provider === "gitlab" ? instanceUrl?.trim().replace(/\/$/, "") || "https://gitlab.com" : "default";
  return `${provider}-${encodeURIComponent(scope)}`;
}

function preferenceKey(kind: "enabled" | "interval" | "include-secrets" | "restore-secrets", provider: SnippetProvider, instanceUrl?: string): string {
  return `dbx-snippet-auto-upload-${kind}-${snippetScope(provider, instanceUrl)}`;
}

export function readSnippetAutoUploadConfig(): SnippetAutoUploadConfig {
  const provider = normalizedProvider(safeLocalStorageGet("dbx-snippet-provider"));
  const instanceUrl = safeLocalStorageGet("dbx-gitlab-instance-url")?.trim().replace(/\/$/, "") || "https://gitlab.com";
  return {
    provider,
    instanceUrl: provider === "gitlab" ? instanceUrl : undefined,
    enabled: safeLocalStorageGet(preferenceKey("enabled", provider, instanceUrl)) === "true",
    intervalMinutes: normalizedSnippetAutoUploadInterval(safeLocalStorageGet(preferenceKey("interval", provider, instanceUrl))),
  };
}

export function writeSnippetAutoUploadFields(provider: SnippetProvider, instanceUrl: string | undefined, values: { enabled: boolean; intervalMinutes: unknown }) {
  const enabledKey = preferenceKey("enabled", provider, instanceUrl);
  // At quota even changing "true" to "false" can fail. A missing key also disables uploads.
  if (!safeLocalStorageSet(enabledKey, String(values.enabled)) && !values.enabled) safeLocalStorageRemove(enabledKey);
  safeLocalStorageSet(preferenceKey("interval", provider, instanceUrl), String(normalizedSnippetAutoUploadInterval(values.intervalMinutes)));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SNIPPET_AUTO_UPLOAD_CONFIG_CHANGED_EVENT));
}

export function snippetAutoUploadSelectionKey(provider: SnippetProvider, instanceUrl?: string): string {
  return `${SNIPPET_AUTO_UPLOAD_SELECTION_STORAGE_KEY_PREFIX}${snippetScope(provider, instanceUrl)}`;
}

export function readSnippetAutoUploadSelection(provider: SnippetProvider, instanceUrl?: string): SyncSelection | undefined {
  const serialized = safeLocalStorageGet(snippetAutoUploadSelectionKey(provider, instanceUrl));
  if (!serialized) return undefined;
  try {
    const selection = JSON.parse(serialized) as SyncSelection;
    if (typeof selection !== "object" || selection === null || typeof selection.includeSecrets !== "boolean") return undefined;
    return { ...selection, includeSecrets: false };
  } catch {
    return undefined;
  }
}

export function writeSnippetAutoUploadSelection(provider: SnippetProvider, instanceUrl: string | undefined, selection: SyncSelection) {
  safeLocalStorageSet(snippetAutoUploadSelectionKey(provider, instanceUrl), JSON.stringify({ ...selection, includeSecrets: false }));
}

export function snippetRemoteContentHashKey(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string): string {
  return `dbx-snippet-auto-upload-remote-hash-${snippetScope(provider, instanceUrl)}-${encodeURIComponent(snippetId.trim())}`;
}

export function readSnippetRemoteContentHash(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string): string | undefined {
  return safeLocalStorageGet(snippetRemoteContentHashKey(provider, instanceUrl, snippetId)) || undefined;
}

// Only a provider response can establish this. A local "include secrets"
// preference says nothing about the contents of an existing remote snapshot.
function protectedVersionKey(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string) {
  return `dbx-snippet-auto-upload-protected-${snippetScope(provider, instanceUrl)}-${encodeURIComponent(snippetId.trim())}`;
}

// Keep the explanation available in this window if storage is full.
const unsavedProtectedVersions = new Map<string, string>();

export function isSnippetAutoUploadProtected(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string): boolean {
  const hash = readSnippetRemoteContentHash(provider, instanceUrl, snippetId);
  const key = protectedVersionKey(provider, instanceUrl, snippetId);
  return !!hash && (unsavedProtectedVersions.get(key) === hash || safeLocalStorageGet(key) === hash);
}

export function markSnippetAutoUploadProtected(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string, hash: string) {
  const key = protectedVersionKey(provider, instanceUrl, snippetId);
  if (safeLocalStorageSet(key, hash)) unsavedProtectedVersions.delete(key);
  else unsavedProtectedVersions.set(key, hash);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SNIPPET_VERSION_CHANGED_EVENT));
}

export function writeSnippetRemoteContentHash(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string, remoteContentHash: string | undefined) {
  const key = snippetRemoteContentHashKey(provider, instanceUrl, snippetId);
  if (remoteContentHash) {
    if (!safeLocalStorageSet(key, remoteContentHash)) return;
  } else {
    safeLocalStorageRemove(key);
    if (safeLocalStorageGet(key)) return;
  }
  const protectedKey = protectedVersionKey(provider, instanceUrl, snippetId);
  if (unsavedProtectedVersions.get(protectedKey) !== remoteContentHash) unsavedProtectedVersions.delete(protectedKey);
  if (safeLocalStorageGet(protectedKey) !== remoteContentHash) safeLocalStorageRemove(protectedKey);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SNIPPET_VERSION_CHANGED_EVENT));
}

function snippetLastUploadKey(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string): string {
  return `${SNIPPET_LAST_UPLOAD_STORAGE_KEY_PREFIX}${snippetScope(provider, instanceUrl)}-${encodeURIComponent(snippetId.trim())}`;
}

export function readSnippetLastSuccessfulUpload(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string): string | undefined {
  if (!snippetId.trim()) return undefined;
  return safeLocalStorageGet(snippetLastUploadKey(provider, instanceUrl, snippetId)) || undefined;
}

export function writeSnippetLastSuccessfulUpload(provider: SnippetProvider, instanceUrl: string | undefined, snippetId: string, uploadedAt = new Date().toISOString()) {
  if (!snippetId.trim()) return;
  safeLocalStorageSet(snippetLastUploadKey(provider, instanceUrl, snippetId), uploadedAt);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SNIPPET_LAST_UPLOAD_CHANGED_EVENT));
}

export function readSnippetSyncSecretPreferences(provider: SnippetProvider, instanceUrl?: string) {
  return {
    includeSecrets: safeLocalStorageGet(preferenceKey("include-secrets", provider, instanceUrl)) === "true",
    restoreSecrets: safeLocalStorageGet(preferenceKey("restore-secrets", provider, instanceUrl)) === "true",
  };
}

export function writeSnippetSyncSecretPreferences(provider: SnippetProvider, instanceUrl: string | undefined, values: { includeSecrets: boolean; restoreSecrets: boolean }) {
  safeLocalStorageSet(preferenceKey("include-secrets", provider, instanceUrl), String(values.includeSecrets));
  safeLocalStorageSet(preferenceKey("restore-secrets", provider, instanceUrl), String(values.restoreSecrets));
}
