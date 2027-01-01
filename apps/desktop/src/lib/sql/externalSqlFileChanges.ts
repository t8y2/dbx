import { normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";
import type { ExternalSqlFileStatus, ExternalSqlFileSnapshot } from "@/lib/backend/tauri";
import type { ExternalSqlFileVersion, QueryTab } from "@/types/database";

export function externalSqlFileMetadataMatches(version: ExternalSqlFileVersion | undefined, status: ExternalSqlFileStatus): boolean {
  return !!version && status.kind === "present" && version.sizeBytes === status.sizeBytes && version.modifiedNs === status.modifiedNs;
}

export function externalSqlFileContentMatchesBaseline(tab: QueryTab, snapshot: ExternalSqlFileSnapshot): boolean {
  return tab.externalSqlFileVersion?.contentHash === snapshot.version.contentHash || tab.originalSql === snapshot.content;
}

export function externalSqlFileVersionWasIgnored(tab: QueryTab, snapshot: ExternalSqlFileSnapshot): boolean {
  return tab.externalSqlIgnoredFileVersion?.contentHash === snapshot.version.contentHash;
}

// The backend serializes disk writes across windows. Here a manual save or
// watcher also waits for the previous response to update the editor baseline,
// so our own write is not reported as an external edit.
const pending = new Map<string, Promise<void>>();
export function withExternalSqlFileAccess<R>(path: string, action: () => Promise<R>): Promise<R> {
  const key = normalizeExternalSqlPath(path);
  const result = (pending.get(key) ?? Promise.resolve()).then(action);
  const release = () => {
    if (pending.get(key) === tail) pending.delete(key);
  };
  const tail = result.then(release, release);
  pending.set(key, tail);
  return result;
}
