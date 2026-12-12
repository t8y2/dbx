import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { uuid } from "@/lib/common/utils";
import { isSavedOpenTab, type OpenTabsStatePayload, type SavedOpenTab } from "@/lib/app/openTabsPersistence";
import type { ResultSqlRecoveryFile } from "@/types/database";

export const OPEN_TAB_RECOVERY_DIR = "open-tab-recovery";

type RecoveryReference = Required<Pick<SavedOpenTab, "sqlRecoveryPath" | "sqlRecoveryFingerprint">>;
const latestVersions = new Map<string, { sql: string; reference: RecoveryReference }>();
const ownedPaths = new Map<string, string>();

function safeFileStem(tabId: string): string {
  return tabId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "tab";
}

function recoveryPathKey(path: unknown): string | undefined {
  return typeof path === "string" ? path.replaceAll("\\", "/") : undefined;
}

async function fingerprint(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const sqlDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const versionSuffix = /^-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.sql$/i;

async function scopedRecoveryFile(tab: Pick<SavedOpenTab, "id" | "sqlRecoveryPath">): Promise<{ directory: string; path: string; versioned: boolean } | undefined> {
  if (typeof tab.sqlRecoveryPath !== "string") return;
  const stored = tab.sqlRecoveryPath.replaceAll("\\", "/");
  const name = stored.slice(stored.lastIndexOf("/") + 1);
  const stem = safeFileStem(tab.id);
  const versioned = name.startsWith(stem) && versionSuffix.test(name.slice(stem.length));
  if (!versioned && name !== `${stem}.sql`) return;

  const { appDataDir, join } = await import("@tauri-apps/api/path");
  const directory = await join(await appDataDir(), OPEN_TAB_RECOVERY_DIR);
  const expected = await join(directory, name);
  if (stored === expected.replaceAll("\\", "/")) return { directory, path: expected, versioned };
}

export async function writeOpenTabSqlRecovery(tabId: string, sql: string, cacheKey = tabId): Promise<RecoveryReference | null> {
  if (!isTauriRuntime()) return null;
  try {
    const [{ appDataDir, join }, { lstat, mkdir, readFile, writeTextFile }] = await Promise.all([import("@tauri-apps/api/path"), import("@tauri-apps/plugin-fs")]);
    const directory = await join(await appDataDir(), OPEN_TAB_RECOVERY_DIR);
    await mkdir(directory, { recursive: true });
    const entry = await lstat(directory);
    if (!entry.isDirectory || entry.isSymlink) return null;
    const bytes = new TextEncoder().encode(sql);
    // UTF-8 text files cannot represent isolated UTF-16 surrogates losslessly.
    if (sqlDecoder.decode(bytes) !== sql) return null;
    const matchesStoredSql = async (path: string): Promise<boolean> => {
      try {
        const file = await lstat(path);
        return file.isFile && !file.isSymlink && file.size === bytes.byteLength && sqlDecoder.decode(await readFile(path)) === sql;
      } catch {
        return false;
      }
    };
    const cached = latestVersions.get(cacheKey);
    if (cached?.sql === sql && (await matchesStoredSql(cached.reference.sqlRecoveryPath))) return cached.reference;
    const sqlRecoveryFingerprint = await fingerprint(bytes);
    const sqlRecoveryPath = await join(directory, `${safeFileStem(tabId)}-${uuid()}.sql`);
    // An earlier snapshot can still refer to its recovery file while this one is saved.
    await writeTextFile(sqlRecoveryPath, sql, { createNew: true });
    ownedPaths.set(sqlRecoveryPath, cacheKey);
    if (!(await matchesStoredSql(sqlRecoveryPath))) return null;
    const reference = { sqlRecoveryPath, sqlRecoveryFingerprint };
    latestVersions.set(cacheKey, { sql, reference });
    return reference;
  } catch (error) {
    console.warn("[DBX][open-tabs:sql-spill:error]", error);
    return null;
  }
}

export async function spillOpenTabResultSql(tab: SavedOpenTab): Promise<void> {
  if (!isTauriRuntime() || !Array.isArray(tab.resultSqlContents)) return;
  for (const [index, sql] of tab.resultSqlContents.entries()) {
    if (typeof sql !== "string") continue;
    const editorVersion = latestVersions.get(tab.id);
    const reference = editorVersion?.sql === sql && editorVersion.reference.sqlRecoveryPath === tab.sqlRecoveryPath ? editorVersion.reference : await writeOpenTabSqlRecovery(tab.id, sql, `${tab.id}:result-sql:${index}`);
    if (reference) tab.resultSqlContents[index] = { ...reference, ownerTabId: tab.id, length: sql.length };
  }
}

export async function readOpenTabResultSql(reference: ResultSqlRecoveryFile): Promise<string | undefined> {
  if (!isTauriRuntime() || typeof reference.ownerTabId !== "string" || !Number.isSafeInteger(reference.length) || reference.length < 1) return;
  if (typeof reference.sqlRecoveryFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(reference.sqlRecoveryFingerprint)) return;
  try {
    const file = await scopedRecoveryFile({ id: reference.ownerTabId, sqlRecoveryPath: reference.sqlRecoveryPath });
    if (!file?.versioned) return;
    const { lstat, readFile } = await import("@tauri-apps/plugin-fs");
    const directory = await lstat(file.directory);
    const entry = await lstat(file.path);
    if (!directory.isDirectory || directory.isSymlink || !entry.isFile || entry.isSymlink || entry.size < reference.length || entry.size > reference.length * 3) return;
    const bytes = await readFile(file.path);
    const sql = sqlDecoder.decode(bytes);
    if (sql.length === reference.length && (await fingerprint(bytes)) === reference.sqlRecoveryFingerprint) return sql;
  } catch {
    // Failed validation leaves the original SQL unavailable for execution.
  }
}

function tabRecoveryPaths(tab: SavedOpenTab) {
  const contents = Array.isArray(tab.resultSqlContents) ? tab.resultSqlContents : [];
  return [tab.sqlRecoveryPath, ...contents.flatMap((content) => (typeof content === "object" && content ? [content.sqlRecoveryPath] : []))].map(recoveryPathKey);
}

export async function pruneOpenTabSqlRecovery(savedTabs: SavedOpenTab[], otherReferences: () => Promise<SavedOpenTab[]>): Promise<void> {
  const referenced = new Set(savedTabs.flatMap(tabRecoveryPaths));
  const replaced = [...ownedPaths].filter(([path]) => !referenced.has(recoveryPathKey(path)));
  if (!replaced.length) return;
  try {
    for (const tab of await otherReferences()) for (const path of tabRecoveryPaths(tab)) referenced.add(path);
    const [{ appDataDir, join }, { exists, lstat, remove }] = await Promise.all([import("@tauri-apps/api/path"), import("@tauri-apps/plugin-fs")]);
    const directory = await lstat(await join(await appDataDir(), OPEN_TAB_RECOVERY_DIR));
    if (!directory.isDirectory || directory.isSymlink) return;
    for (const [path, tabId] of replaced) {
      if (referenced.has(recoveryPathKey(path))) continue;
      try {
        if (await exists(path)) await remove(path);
        ownedPaths.delete(path);
        if (latestVersions.get(tabId)?.reference.sqlRecoveryPath === path) latestVersions.delete(tabId);
      } catch (error) {
        console.warn("[DBX][open-tabs:sql-recovery-cleanup]", error);
      }
    }
  } catch (error) {
    console.warn("[DBX][open-tabs:sql-recovery-cleanup]", error);
  }
}

export function workspaceSqlDrafts(payload: OpenTabsStatePayload | null | undefined): SavedOpenTab[] {
  const open = Array.isArray(payload?.tabs) ? payload.tabs : [];
  const closed = Array.isArray(payload?.closedQueryDrafts) ? payload.closedQueryDrafts.map(closedDraftTab) : [];
  const ownershipBlocked = Array.isArray(payload?.ownershipBlockedDrafts) ? payload.ownershipBlockedDrafts.map(closedDraftTab) : [];
  return [...open, ...closed, ...ownershipBlocked].filter(isSavedOpenTab);
}

export function detachedSqlDraftReferences(records: unknown[]): SavedOpenTab[] {
  return records.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const record = value as { kind?: unknown; tab?: unknown; additionalTabs?: unknown; payload?: OpenTabsStatePayload };
    if (record.kind === "workspace-window") return workspaceSqlDrafts(record.payload);
    const extra = Array.isArray(record.additionalTabs) ? record.additionalTabs.map(closedDraftTab) : [];
    return [record.tab, ...extra].filter(isSavedOpenTab);
  });
}

function closedDraftTab(entry: unknown): unknown {
  return entry && typeof entry === "object" && "tab" in entry ? entry.tab : undefined;
}

function matchesPreview(preview: SavedOpenTab, sql: unknown): boolean {
  return typeof sql === "string" && typeof preview.sql === "string" && preview.sql.length < sql.length && sql.length === preview.sqlTruncatedChars && sql.startsWith(preview.sql);
}

function sameDraft(preview: SavedOpenTab, candidate: SavedOpenTab): boolean {
  return (
    candidate.id === preview.id &&
    (candidate.createdAt === undefined || preview.createdAt === undefined || candidate.createdAt === preview.createdAt) &&
    candidate.connectionId === preview.connectionId &&
    candidate.database === preview.database &&
    candidate.catalog === preview.catalog &&
    candidate.schema === preview.schema &&
    candidate.savedSqlId === preview.savedSqlId &&
    candidate.externalSqlPath === preview.externalSqlPath &&
    (candidate.mode ?? "query") === (preview.mode ?? "query")
  );
}

function samePreviewVersion(preview: SavedOpenTab, candidate: SavedOpenTab): boolean {
  if (!sameDraft(preview, candidate)) return false;
  if (preview.sqlRecoveryFingerprint) return !candidate.sqlRecoveryFingerprint || preview.sqlRecoveryFingerprint === candidate.sqlRecoveryFingerprint;
  return (
    (!preview.editorSelection || !candidate.editorSelection || (preview.editorSelection.anchor === candidate.editorSelection.anchor && preview.editorSelection.head === candidate.editorSelection.head)) &&
    (candidate.sqlTruncated ? candidate.sql === preview.sql && candidate.sqlTruncatedChars === preview.sqlTruncatedChars : matchesPreview(preview, candidate.sql))
  );
}

interface RecoveryCandidate {
  sql: string;
  reference?: RecoveryReference;
}

async function readCandidate(preview: SavedOpenTab, candidate: SavedOpenTab): Promise<RecoveryCandidate | undefined> {
  try {
    if (candidate.sqlTruncated && (candidate.sql !== preview.sql || candidate.sqlTruncatedChars !== preview.sqlTruncatedChars)) return;
    if (candidate.sqlRecoveryFingerprint && preview.sqlRecoveryFingerprint && candidate.sqlRecoveryFingerprint !== preview.sqlRecoveryFingerprint) return;
    const expected = preview.sqlRecoveryFingerprint ?? candidate.sqlRecoveryFingerprint;
    if (candidate.sqlTruncated) {
      const file = await scopedRecoveryFile(candidate);
      if (!file) return;
      const { lstat, readFile } = await import("@tauri-apps/plugin-fs");
      const directory = await lstat(file.directory);
      if (!directory.isDirectory || directory.isSymlink) return;
      const entry = await lstat(file.path);
      if (!entry.isFile || entry.isSymlink) return;
      if (entry.size < preview.sqlTruncatedChars! || entry.size > preview.sqlTruncatedChars! * 3) return;
      const sql = sqlDecoder.decode(await readFile(file.path));
      if (!matchesPreview(preview, sql) || (expected && (await fingerprint(new TextEncoder().encode(sql))) !== expected)) return;
      return {
        sql,
        ...(expected && file.versioned ? { reference: { sqlRecoveryPath: file.path, sqlRecoveryFingerprint: expected } } : {}),
      };
    } else if (typeof candidate.sql === "string" && matchesPreview(preview, candidate.sql) && (!expected || (await fingerprint(new TextEncoder().encode(candidate.sql))) === expected)) {
      return { sql: candidate.sql };
    }
  } catch {
    // A missing, unreadable or invalid file leaves the original preview recoverable.
  }
}

export async function restoreOpenTabSql(preview: SavedOpenTab, replicas: SavedOpenTab[] = [], handoffs: SavedOpenTab[] = [], reuseWorkspaceFile = false): Promise<SavedOpenTab> {
  if (!preview.sqlTruncated || !isTauriRuntime()) return preview;
  if (typeof preview.sql !== "string" || !Number.isSafeInteger(preview.sqlTruncatedChars) || preview.sqlTruncatedChars! <= preview.sql.length) return preview;
  const matchingReplicas = replicas.filter((candidate) => samePreviewVersion(preview, candidate));
  const matchingHandoffs = handoffs.filter((candidate) => sameDraft(preview, candidate) && !!preview.sqlRecoveryFingerprint && preview.sqlRecoveryFingerprint === candidate.sqlRecoveryFingerprint);
  const candidates = [preview, ...matchingReplicas, ...matchingHandoffs];
  const files = new Map<string, SavedOpenTab>();
  const inline = candidates.filter((candidate) => !candidate.sqlTruncated);
  for (const candidate of candidates) {
    if (!candidate.sqlTruncated || typeof candidate.sqlRecoveryPath !== "string") continue;
    const path = recoveryPathKey(candidate.sqlRecoveryPath)!;
    const previous = files.get(path);
    if (previous?.sqlRecoveryFingerprint && candidate.sqlRecoveryFingerprint && previous.sqlRecoveryFingerprint !== candidate.sqlRecoveryFingerprint) return preview;
    if (!previous?.sqlRecoveryFingerprint) files.set(path, candidate);
  }
  let recovered: RecoveryCandidate | undefined;
  for (const candidate of [...files.values(), ...inline]) {
    const result = await readCandidate(preview, candidate);
    if (!result) continue;
    if (recovered && result.sql !== recovered.sql) return preview;
    recovered ??= result;
  }
  if (!recovered) return preview;
  if (reuseWorkspaceFile && recovered.reference && recoveryPathKey(preview.sqlRecoveryPath) === recoveryPathKey(recovered.reference.sqlRecoveryPath)) {
    latestVersions.set(preview.id, { sql: recovered.sql, reference: recovered.reference });
    ownedPaths.set(recovered.reference.sqlRecoveryPath, preview.id);
  }
  return { ...preview, sql: recovered.sql, sqlTruncated: undefined, sqlTruncatedChars: undefined, sqlRecoveryPath: undefined, sqlRecoveryFingerprint: undefined };
}

async function mapWorkspaceDrafts(payload: OpenTabsStatePayload, update: (draft: SavedOpenTab) => SavedOpenTab | Promise<SavedOpenTab>): Promise<OpenTabsStatePayload> {
  const restore = (value: unknown) => (isSavedOpenTab(value) ? update(value) : value);
  return {
    ...payload,
    tabs: await Promise.all(payload.tabs.map(restore)),
    ...(Array.isArray(payload.closedQueryDrafts) ? { closedQueryDrafts: await Promise.all(payload.closedQueryDrafts.map(async (entry) => (closedDraftTab(entry) ? { ...(entry as object), tab: await restore(closedDraftTab(entry)) } : entry))) } : {}),
    ...(Array.isArray(payload.ownershipBlockedDrafts) ? { ownershipBlockedDrafts: await Promise.all(payload.ownershipBlockedDrafts.map(async (entry) => (isSavedOpenTab(entry?.tab) ? { ...entry, tab: await update(entry.tab) } : entry))) } : {}),
  };
}

export function restoreWorkspaceSql(payload: OpenTabsStatePayload, sibling?: OpenTabsStatePayload | null, handoffs: SavedOpenTab[] = []): Promise<OpenTabsStatePayload> {
  const replicas = workspaceSqlDrafts(sibling);
  return mapWorkspaceDrafts(payload, (draft) => restoreOpenTabSql(draft, replicas, handoffs, true));
}

export function preserveUnresolvedSqlReplicas(payload: OpenTabsStatePayload, previous: OpenTabsStatePayload | null, unresolvedIds: Set<string>): Promise<OpenTabsStatePayload> {
  const replicas = workspaceSqlDrafts(previous);
  return mapWorkspaceDrafts(payload, (draft) => {
    if (!unresolvedIds.has(draft.id)) return draft;
    // Preserve a different recovery reference until the user edits the preview or a later restore can resolve it.
    return replicas.find((candidate) => (!candidate.sqlTruncated || candidate.sqlRecoveryPath) && samePreviewVersion(draft, candidate)) ?? draft;
  });
}
