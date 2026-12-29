import type { ConnectionConfig, SidebarLayout, SidebarOrderEntry, TunnelProfile } from "@/types/database";
import { filterSidebarLayoutByConnectionIds as filterLayoutByConnectionIds, remapSidebarLayoutConnectionIds } from "@/lib/sidebar/sidebarLayout";
import { buildOracleTnsConnectionString, parseOracleTnsConnectionString } from "@/lib/connection/oracleTnsConnection";
import { parseSqlServerJdbcParams } from "@/lib/connection/sqlServerLegacyCompatibility";

export type ConnectionExportProtection = { mode: "encrypted"; passphrase: string } | { mode: "plaintext" };

export interface ConnectionConfigBundle {
  connections: ConnectionConfig[];
  layout?: SidebarLayout;
  tunnelProfiles?: TunnelProfile[];
}

export interface ConnectionConfigSnapshotOptions {
  connectTimeoutSecs: (connection: ConnectionConfig) => number;
  queryTimeoutSecs: (connection: ConnectionConfig) => number;
  writeTimeoutSecs?: (connection: ConnectionConfig) => number;
  idleDisconnectSecs?: (connection: ConnectionConfig) => number;
  keepaliveIntervalSecs?: (connection: ConnectionConfig) => number;
}

export function selectedConnectionIdSet(connectionIds: Iterable<string> | undefined): Set<string> | undefined {
  if (connectionIds == null) return undefined;
  return new Set(Array.from(connectionIds).filter((id) => typeof id === "string" && id.length > 0));
}

export function filterConnectionsByIds(connections: ConnectionConfig[], selectedIds?: Iterable<string>): ConnectionConfig[] {
  const selected = selectedConnectionIdSet(selectedIds);
  if (!selected) return [...connections];
  return connections.filter((connection) => selected.has(connection.id));
}

export function filterSidebarLayoutByConnectionIds(layout: SidebarLayout | null | undefined, selectedIds: Iterable<string>): SidebarLayout {
  return filterLayoutByConnectionIds(layout, Array.from(selectedConnectionIdSet(selectedIds) ?? []));
}

export function referencedTunnelProfileIds(connections: Iterable<Pick<ConnectionConfig, "transport_layers">>): Set<string> {
  const ids = new Set<string>();
  for (const connection of connections) {
    for (const layer of connection.transport_layers ?? []) {
      if (typeof layer.profile_id === "string" && layer.profile_id) ids.add(layer.profile_id);
    }
  }
  return ids;
}

export function filterTunnelProfilesByIds(profiles: TunnelProfile[], selectedIds: Iterable<string>): TunnelProfile[] {
  const selected = selectedConnectionIdSet(selectedIds);
  if (!selected) return [...profiles];
  const seen = new Set<string>();
  const filtered: TunnelProfile[] = [];
  for (const profile of profiles) {
    if (!selected.has(profile.id) || seen.has(profile.id)) continue;
    seen.add(profile.id);
    filtered.push(profile);
  }
  return filtered;
}

export function snapshotConnectionsForExport(connections: ConnectionConfig[], options: ConnectionConfigSnapshotOptions): ConnectionConfig[] {
  return connections.map((connection) => ({
    ...connection,
    connect_timeout_secs: connection.connect_timeout_inherit === true ? options.connectTimeoutSecs(connection) : connection.connect_timeout_secs,
    query_timeout_secs: connection.query_timeout_inherit === true ? options.queryTimeoutSecs(connection) : connection.query_timeout_secs,
    write_timeout_secs: connection.write_timeout_inherit === true && options.writeTimeoutSecs ? options.writeTimeoutSecs(connection) : connection.write_timeout_secs,
    idle_disconnect_secs: connection.idle_disconnect_inherit === true && options.idleDisconnectSecs ? options.idleDisconnectSecs(connection) : connection.idle_disconnect_secs,
    keepalive_interval_secs: connection.keepalive_interval_inherit === true && options.keepaliveIntervalSecs ? options.keepaliveIntervalSecs(connection) : connection.keepalive_interval_secs,
  }));
}

/** Remove every credential-bearing field before creating a plaintext bundle. */
export function scrubConnectionForPlaintextExport(connection: ConnectionConfig): ConnectionConfig {
  const scrubbed: ConnectionConfig = JSON.parse(JSON.stringify(connection)) as ConnectionConfig;
  // Plaintext bundles intentionally omit the saved password. Stop the imported
  // connection from treating the scrubbed empty string as a saved credential
  // and silently connecting without asking the user for the password.
  if (connection.password) scrubbed.save_password = false;
  scrubbed.password = "";
  scrubbed.url_params = scrubUrlParams(scrubbed.url_params, scrubbed.db_type === "sqlserver");
  scrubbed.init_script = undefined;
  // An Oracle TNS connection keeps its alias and the TNS_ADMIN directory that
  // resolves it in `connection_string`. Blanking it drops the directory, so a
  // re-imported link cannot resolve the alias and has to be reconfigured from
  // scratch (issue #12672). The value DBX builds carries no credentials, and
  // the guard below refuses to keep anything else.
  scrubbed.connection_string = preservedOracleTnsConnectionString(connection);
  scrubbed.redis_sentinel_password = "";
  scrubbed.connection_secrets = {};
  scrubbed.transport_layers = (scrubbed.transport_layers ?? []).map((layer) => {
    const copy = { ...layer } as typeof layer;
    if (copy.type === "ssh") {
      copy.password = "";
      copy.key_passphrase = "";
    } else if (copy.type === "proxy") {
      copy.password = "";
    } else {
      copy.token = "";
    }
    return copy;
  });
  scrubbed.external_config = scrubExternalConfig(scrubbed.external_config);
  return scrubbed;
}

export function scrubTunnelProfileForPlaintextExport(profile: TunnelProfile): TunnelProfile {
  const scrubbed = { ...profile };
  if (scrubbed.type === "ssh") {
    scrubbed.password = "";
    scrubbed.key_passphrase = "";
  } else if (scrubbed.type === "proxy") {
    scrubbed.password = "";
  } else {
    scrubbed.token = "";
  }
  return scrubbed;
}

function scrubExternalConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubExternalConfig);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/password|passphrase|secret|token|api[_-]?key|clientsecret|accesstoken|privatekey/i.test(key)) {
      output[key] = typeof child === "string" ? "" : null;
    } else if (key === "auth" && child && typeof child === "object" && !Array.isArray(child) && (child as Record<string, unknown>).kind === "apiKey") {
      output[key] = { ...(scrubExternalConfig(child) as Record<string, unknown>), value: "" };
    } else {
      output[key] = scrubExternalConfig(child);
    }
  }
  return output;
}

function scrubUrlParams(value: string | undefined, sqlServer = false): string | undefined {
  if (typeof value !== "string") return value;
  const scrubPart = (part: string): string => {
    const separator = part.indexOf("=");
    if (separator < 0) return part;
    const key = part.slice(0, separator);
    const normalized = key.trim().toLowerCase().replace(/[_-]/g, "");
    const secret = /password|passphrase|secret|token|apikey|privatekey|clientsecret/.test(normalized) || (sqlServer && key.trim().toLowerCase() === "pwd");
    return secret ? key + "=" : part;
  };
  if (sqlServer) {
    const parsed = parseSqlServerJdbcParams(value);
    // An unclosed value can hide later credentials, so omit malformed parameters.
    if (parsed.unterminatedValue) return undefined;
    const prefix = value.trim().startsWith("?") ? "?" : "";
    return prefix + parsed.parts.map((part) => `${part.separator}${scrubPart(part.value)}`).join("");
  }
  return value.split("&").map(scrubPart).join("&");
}

/**
 * The only `connection_string` a plaintext bundle keeps: a DBX-built Oracle TNS
 * string (`jdbc:oracle:thin:@<alias>?TNS_ADMIN=<dir>`), which holds no
 * credentials of its own — username and password live in their own fields.
 * Anything else (JDBC URLs, DSNs, ad-hoc strings) is credential-bearing and is
 * still dropped.
 */
function preservedOracleTnsConnectionString(connection: ConnectionConfig): string | undefined {
  if (connection.db_type !== "oracle" || connection.oracle_connection_type !== "tns") return undefined;
  const parsed = parseOracleTnsConnectionString(connection.connection_string);
  if (!parsed?.tnsAdmin) return undefined;
  // Rebuild the string from the only two fields a plaintext bundle may carry
  // instead of forwarding the stored one. A query name only has to *decode* to
  // `user`/`password` to be read as a credential by the JDBC layer, which decodes
  // every name with URLDecoder and trims it (`?%70assword=`, `?+password=`,
  // `?password%20=`), so matching names in the raw text cannot prove the string
  // credential-free. Rebuilding drops every parameter but TNS_ADMIN.
  return buildOracleTnsConnectionString(parsed.alias, parsed.tnsAdmin);
}

export function buildConnectionConfigBundle(connections: ConnectionConfig[], layout: SidebarLayout | null | undefined, tunnelProfiles: TunnelProfile[], selectedIds?: Iterable<string>): ConnectionConfigBundle {
  const selectedConnections = filterConnectionsByIds(connections, selectedIds);
  const selectedConnectionIds = selectedConnections.map((connection) => connection.id);
  return {
    connections: selectedConnections,
    layout: filterSidebarLayoutByConnectionIds(layout, selectedConnectionIds),
    tunnelProfiles: filterTunnelProfilesByIds(tunnelProfiles, referencedTunnelProfileIds(selectedConnections)),
  };
}

export function parseConnectionConfigObject(value: unknown): ConnectionConfigBundle {
  if (Array.isArray(value)) {
    return { connections: value as ConnectionConfig[] };
  }

  if (!value || typeof value !== "object") {
    return { connections: [] };
  }

  const parsed = value as {
    format?: unknown;
    connections?: unknown;
    layout?: SidebarLayout;
    tunnelProfiles?: unknown;
  };

  if (parsed.format === "dbx-config" && Array.isArray(parsed.connections)) {
    return { connections: parsed.connections as ConnectionConfig[] };
  }

  if (Array.isArray(parsed.connections)) {
    return {
      connections: parsed.connections as ConnectionConfig[],
      layout: parsed.layout?.groups && parsed.layout?.order ? parsed.layout : undefined,
      tunnelProfiles: Array.isArray(parsed.tunnelProfiles) ? (parsed.tunnelProfiles as TunnelProfile[]) : undefined,
    };
  }

  return { connections: [] };
}

export function selectConnectionConfigBundle(bundle: ConnectionConfigBundle, selectedIds?: Iterable<string>): ConnectionConfigBundle {
  const selectedConnections = filterConnectionsByIds(bundle.connections, selectedIds);
  const selectedConnectionIds = selectedConnections.map((connection) => connection.id);
  return {
    connections: selectedConnections,
    layout: bundle.layout ? filterSidebarLayoutByConnectionIds(bundle.layout, selectedConnectionIds) : undefined,
    tunnelProfiles: filterTunnelProfilesByIds(bundle.tunnelProfiles ?? [], referencedTunnelProfileIds(selectedConnections)),
  };
}

/** Ordinary file imports deduplicate connections while keeping cloud sync's ID merge policy separate. */
export function prepareConnectionConfigImport(
  bundle: ConnectionConfigBundle,
  existingConnections: Iterable<Pick<ConnectionConfig, "id" | "name" | "host" | "port"> | string>,
  existingTunnelProfileIds: Iterable<string>,
  createId: () => string,
  existingLayout?: SidebarLayout | null,
): ConnectionConfigBundle {
  const existingConnectionList = Array.from(existingConnections);
  const existingConnectionIds = new Set(existingConnectionList.map((connection) => (typeof connection === "string" ? connection : connection.id)));
  const existingFolderPaths = connectionFolderPathMap(existingLayout);
  const bundleFolderPaths = connectionFolderPathMap(bundle.layout);
  const existingByIdentity = new Map<string, string>();
  for (const connection of existingConnectionList) {
    if (typeof connection === "string") continue;
    existingByIdentity.set(connectionIdentity(connection, existingFolderPaths.get(connection.id)), connection.id);
  }

  const sourceConnections = bundle.connections.map((connection, index) => ({
    ...connection,
    // Anonymous legacy entries need a stable key for layout/reference remapping.
    id: connection.id?.trim() || `__dbx_import_${index}`,
  }));
  const connectionIds = new Map<string, string>();
  const importedConnections: ConnectionConfig[] = [];
  const importedByIdentity = new Map<string, string>();
  const seenSourceIds = new Set<string>();
  const occupiedConnectionIds = new Set(existingConnectionIds);

  for (const source of sourceConnections) {
    if (seenSourceIds.has(source.id)) throw new Error("DUPLICATE_IMPORT_ID");
    seenSourceIds.add(source.id);

    const identity = connectionIdentity(source, bundleFolderPaths.get(source.id));
    const duplicateId = existingByIdentity.get(identity) ?? importedByIdentity.get(identity);
    if (duplicateId) {
      connectionIds.set(source.id, duplicateId);
      continue;
    }

    let targetId = createId();
    while (!targetId || occupiedConnectionIds.has(targetId)) targetId = createId();
    occupiedConnectionIds.add(targetId);
    connectionIds.set(source.id, targetId);
    importedByIdentity.set(identity, targetId);
    importedConnections.push({ ...source, id: targetId });
  }

  const sourceProfiles = new Map<string, TunnelProfile>();
  for (const profile of bundle.tunnelProfiles ?? []) {
    const id = profile.id?.trim();
    if (id && !sourceProfiles.has(id)) sourceProfiles.set(id, { ...profile, id });
  }
  const profileIds = new Map<string, string>();
  const importedTunnelProfileIds = new Set<string>();
  const occupiedProfileIds = new Set(existingTunnelProfileIds);
  for (const connection of importedConnections) {
    for (const layer of connection.transport_layers ?? []) {
      const sourceProfileId = layer.profile_id;
      if (!sourceProfileId || !sourceProfiles.has(sourceProfileId) || profileIds.has(sourceProfileId)) continue;
      let targetId = sourceProfileId;
      if (occupiedProfileIds.has(targetId)) {
        targetId = createId();
        while (!targetId || occupiedProfileIds.has(targetId)) targetId = createId();
      }
      occupiedProfileIds.add(targetId);
      profileIds.set(sourceProfileId, targetId);
      importedTunnelProfileIds.add(sourceProfileId);
    }
  }

  return {
    connections: importedConnections.map((connection) => ({
      ...connection,
      transport_layers: connection.transport_layers?.map((layer) => ({
        ...layer,
        // Never leave an unresolved source ID pointing at an unrelated local profile.
        profile_id: layer.profile_id ? profileIds.get(layer.profile_id) : undefined,
      })),
    })),
    tunnelProfiles: Array.from(importedTunnelProfileIds, (sourceId) => ({ ...sourceProfiles.get(sourceId)!, id: profileIds.get(sourceId)! })),
    layout: bundle.layout ? filterSidebarLayoutByConnectionIds(remapSidebarLayoutConnectionIds(bundle.layout, connectionIds), connectionIds.values()) : undefined,
  };
}

function connectionFolderPathMap(layout: SidebarLayout | null | undefined): Map<string, string> {
  const paths = new Map<string, string>();
  if (!layout) return paths;
  const groupNames = new Map(layout.groups.map((group) => [group.id, group.name]));
  const walk = (entries: SidebarOrderEntry[], prefix: string[]) => {
    for (const entry of entries) {
      if (entry.type === "connection") {
        if (!paths.has(entry.id)) paths.set(entry.id, prefix.join("/"));
      } else {
        const groupName = groupNames.get(entry.id) ?? entry.id;
        const nextPrefix = [...prefix, groupName];
        const children = entry.children ?? entry.connectionIds?.map((id) => ({ type: "connection" as const, id })) ?? [];
        walk(children, nextPrefix);
      }
    }
  };
  walk(layout.order, []);
  return paths;
}

function connectionIdentity(connection: Pick<ConnectionConfig, "name" | "host" | "port">, folderPath = ""): string {
  return JSON.stringify([folderPath, connection.name, connection.host, connection.port]);
}
