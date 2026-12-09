import type { ConnectionConfig, SidebarLayout, TunnelProfile } from "@/types/database";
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
  return connections.map(({ edit_revision: _editRevision, password_retirement_proof: _passwordRetirementProof, ...connection }) => ({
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
  delete scrubbed.edit_revision;
  delete scrubbed.password_retirement_proof;
  scrubbed.password = "";
  const sqlServer = connection.db_type === "sqlserver" || (connection.db_type === "jdbc" && /^jdbc:(?:jtds:)?sqlserver:/i.test(connection.connection_string?.trim() ?? ""));
  scrubbed.url_params = scrubUrlParams(scrubbed.url_params, sqlServer, connection.db_type === "cloudflare-d1");
  scrubbed.init_script = undefined;
  // An Oracle TNS connection keeps its alias and the TNS_ADMIN directory that
  // resolves it in `connection_string`. Blanking it drops the directory, so a
  // re-imported link cannot resolve the alias and has to be reconfigured from
  // scratch (issue #12672). The value DBX builds carries no credentials, and
  // the guard below refuses to keep anything else.
  scrubbed.connection_string = preservedOracleTnsConnectionString(connection);
  scrubbed.redis_sentinel_password = "";
  scrubbed.redis_password_provided = undefined;
  scrubbed.redis_sentinel_password_provided = undefined;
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

function decodeParameterEscapes(value: string): string {
  // The credential names and URL delimiters we inspect are ASCII. Decode them even if another escape is malformed.
  return value.replace(/%([0-7][\da-f])/gi, (_, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
}

function proxyAuthority(url: string): RegExpExecArray {
  return /^((?:(?:[a-z][a-z\d+.-]*:)?\/{2,})?)([^/?#\\]*)/i.exec(url)!;
}

function parsedProxyHasUserinfo(value: string): boolean {
  // Reqwest also tries an HTTP URL when the supplied proxy has no valid scheme with a host.
  for (const candidate of [value, `http://${value}`]) {
    try {
      const url = new URL(candidate);
      if (url.hostname) return Boolean(url.username || url.password);
    } catch {
      // The next candidate may still be accepted as a proxy.
    }
  }
  return false;
}

function scrubProxyUserinfo(value: string, sqlServer: boolean): string {
  const trimmed = value.trim();
  const braced = sqlServer && trimmed.startsWith("{") && trimmed.endsWith("}");
  const url = braced ? trimmed.slice(1, -1) : trimmed;
  const [, prefix, authority] = proxyAuthority(url);
  const decoded = prefix ? undefined : proxyAuthority(decodeParameterEscapes(url));
  const at = authority.lastIndexOf("@");
  if (at >= 0 && !decoded?.[1]) {
    const start = value.length - value.trimStart().length + Number(braced);
    return value.slice(0, start + prefix.length) + value.slice(start + prefix.length + at + 1);
  }

  // Preserve ordinary path/query/fragment text. For an ambiguous encoded authority, drop only this option's value.
  const encodedUserinfo = decoded ? decoded[2].includes("@") : /%40/i.test(authority);
  if (encodedUserinfo || (url.includes("@") && parsedProxyHasUserinfo(url))) return "";
  return value;
}

function urlParameterName(key: string): string {
  return decodeParameterEscapes(key.trim().replace(/^\?+/, "")).trim().toLowerCase();
}

function isSecretUrlParameter(name: string, sqlServer: boolean): boolean {
  return /password|passphrase|secret|token|apikey|privatekey/.test(name.replace(/[_-]/g, "")) || (sqlServer && name === "pwd");
}

function scrubUrlParams(value: string | undefined, sqlServer: boolean, cloudflareD1: boolean): string | undefined {
  if (typeof value !== "string") return value;
  const scrubPart = (part: string, proxyOnly = false): string => {
    const separator = part.indexOf("=");
    if (separator < 0) return part;
    const key = part.slice(0, separator);
    const name = urlParameterName(key);
    if (name === "proxy" || name === "http_proxy" || name === "https_proxy") return key + "=" + scrubProxyUserinfo(part.slice(separator + 1), sqlServer);
    return !proxyOnly && isSecretUrlParameter(name, sqlServer) ? key + "=" : part;
  };
  if (sqlServer) {
    const parsed = parseSqlServerJdbcParams(value);
    // An unclosed value can hide later credentials, so omit malformed parameters.
    if (parsed.unterminatedValue) return undefined;
    const prefix = value.trim().startsWith("?") ? "?" : "";
    return prefix + parsed.parts.map((part) => `${part.separator}${scrubPart(part.value)}`).join("");
  }
  if (cloudflareD1)
    return value
      .split(/([&;])/)
      .map((part) => scrubPart(part))
      .join("");
  // A semicolon can be part of a regular query value. Preserve the whole redaction of a secret value.
  return value
    .split("&")
    .map((part) => {
      const separator = part.indexOf("=");
      if (separator >= 0 && isSecretUrlParameter(urlParameterName(part.slice(0, separator)), false)) return part.slice(0, separator + 1);
      return part
        .split(/(;)/)
        .map((option) => scrubPart(option, true))
        .join("");
    })
    .join("&");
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
export function prepareConnectionConfigImport(bundle: ConnectionConfigBundle, existingConnections: Iterable<Pick<ConnectionConfig, "id" | "name" | "host" | "port"> | string>, existingTunnelProfileIds: Iterable<string>, createId: () => string): ConnectionConfigBundle {
  const existingConnectionList = Array.from(existingConnections);
  const existingConnectionIds = new Set(existingConnectionList.map((connection) => (typeof connection === "string" ? connection : connection.id)));
  const existingByIdentity = new Map<string, string>();
  for (const connection of existingConnectionList) {
    if (typeof connection === "string") continue;
    existingByIdentity.set(connectionIdentity(connection), connection.id);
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

    const identity = connectionIdentity(source);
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

function connectionIdentity(connection: Pick<ConnectionConfig, "name" | "host" | "port">): string {
  return JSON.stringify([connection.name, connection.host, connection.port]);
}
