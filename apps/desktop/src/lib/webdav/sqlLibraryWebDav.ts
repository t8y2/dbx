import type { WebDavConfig, SyncSelection, SyncSnapshotCatalog } from "@/lib/backend/api";
import { DEFAULT_WEB_DAV_REMOTE_PATH, webDavSyncTarget } from "./webdavAutoUploadConfig";

type Catalog = Pick<SyncSnapshotCatalog, "savedSqlFiles" | "savedSqlFolders">;
// The backend joins this path as a URL. Appending a suffix to a query
// or fragment could otherwise overwrite the configured full backup.
export function validLibraryTarget(config: WebDavConfig) {
  const path = config.remotePath?.trim() || DEFAULT_WEB_DAV_REMOTE_PATH;
  if (/[?#\\\p{Cc}]/u.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path.replace(/^\/+/, ""))) return false;
  try {
    const endpoint = new URL(config.endpoint);
    return ["http:", "https:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash;
  } catch {
    return false;
  }
}

// The menu can use a saved account or anonymous access, never the settings draft.
export async function libraryCredentialsReady(config: WebDavConfig, status: (config: WebDavConfig) => Promise<{ hasSavedPassword: boolean }>) {
  return !config.username?.trim() || (await status(config)).hasSavedPassword;
}

export function libraryTarget(config: WebDavConfig) {
  const path = config.remotePath?.trim() || DEFAULT_WEB_DAV_REMOTE_PATH;
  return { ...config, remotePath: path + ".sql-library.json" };
}

// A missing category can mean "all" in a snapshot, even on restore.
// Name every category explicitly and use ID lists so restores merge.
export function librarySelection(catalog: Catalog): SyncSelection {
  return {
    connections: [],
    connectionSecrets: [],
    tunnelProfiles: [],
    tunnelSecrets: [],
    desktopSettings: [],
    editorSettings: [],
    aiConfigs: [],
    pluginUiStorage: [],
    sidebarLayout: false,
    pinnedTreeNodeIds: false,
    includeSecrets: false,
    syncCredentials: false,
    savedSqlFolders: catalog.savedSqlFolders.map((item) => item.id),
    savedSqlFiles: catalog.savedSqlFiles.map((item) => item.id),
  };
}

export function libraryTransferReady(config: WebDavConfig | null, prepared: WebDavConfig, selection: SyncSelection, openFileIds: ReadonlySet<string>) {
  return !!config && validLibraryTarget(config) && webDavSyncTarget(libraryTarget(config)) === webDavSyncTarget(prepared) && !!selection.savedSqlFiles?.length && !selection.savedSqlFiles.some((id) => openFileIds.has(id));
}

function onlySql(catalog: SyncSnapshotCatalog) {
  return (
    !catalog.hasEncryptedSecrets &&
    !catalog.hasSidebarLayout &&
    !catalog.hasPinnedTreeNodeIds &&
    [catalog.connections, catalog.connectionSecrets, catalog.tunnelProfiles, catalog.tunnelSecrets, catalog.desktopSettings, catalog.editorSettings, catalog.aiConfigs, catalog.pluginUiStorage].every((items) => items.length === 0)
  );
}

// Inspect twice, before showing the confirmation and again on acceptance.
// A first upload may create the file. All other errors must block writes.
export async function inspectLibraryTransfer(upload: boolean, inspect: () => Promise<SyncSnapshotCatalog>, readLocal: () => Promise<Catalog>) {
  const remote = await inspect();
  const remoteRevision = remote.sqlLibraryRevision;
  // An old server can return a name-only catalog. It cannot enforce a
  // conditional write, so never treat a missing validator as a missing file.
  if (!remoteRevision || (remoteRevision.kind !== "missing" && remoteRevision.kind !== "present")) throw new Error("Missing WebDAV validator");
  if (remoteRevision.kind === "missing" && !upload) throw new Error("Missing SQL snapshot");
  if (remoteRevision.kind === "present") {
    if (!onlySql(remote)) throw new Error("Expected a SQL-only snapshot");
    if (!/^[a-f0-9]{64}$/.test(remoteRevision.digest) || (upload && !remoteRevision.etag)) throw new Error("Missing WebDAV validator");
  }
  const local = await readLocal();
  return {
    selection: librarySelection(upload ? local : remote),
    remoteRevision,
    revision: JSON.stringify([remoteRevision, remote.exportedAt, remote.savedSqlFolders, remote.savedSqlFiles, local.savedSqlFolders, local.savedSqlFiles]),
  };
}
