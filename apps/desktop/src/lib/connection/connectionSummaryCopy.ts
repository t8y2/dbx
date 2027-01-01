import { connectionParameterSyntax } from "@/lib/connection/connectionParameterCatalog";
import { parameterIsSecret, parseConnectionParameters } from "@/lib/connection/connectionParameterDocument";
import { redactConnectionStringSecrets } from "@/lib/connection/connectionStringRedaction";
import { elasticsearchAuthTypeFromConfig } from "@/lib/connection/elasticsearchKibanaProxy";
import { databaseManifestEntry } from "@/lib/database/databaseDriverManifest";
import { effectiveRedisDatabaseIndex } from "@/lib/redis/redisDatabaseIndex";
import { isSavedCredential } from "@/lib/security/passwordViewer";
import type { ConnectionConfig, SshTunnelConfig } from "@/types/database";

export type ConnectionSummaryCopyFormat = "details" | "detailsWithPassword";

/** Summary formats that include stored plaintext secrets; callers should confirm first. */
export const CONNECTION_SUMMARY_COPY_WITH_PASSWORD_FORMATS: ReadonlySet<ConnectionSummaryCopyFormat> = new Set(["detailsWithPassword"]);

export type ConnectionSummaryField = "name" | "type" | "host" | "port" | "filePath" | "database" | "schema" | "username" | "password" | "connectionString" | "urlParams" | "ssl" | "sshHost" | "sshPort" | "sshUser" | "sshPassword";

export type ConnectionSummaryCopyConfig = Pick<ConnectionConfig, "db_type" | "host" | "port" | "username" | "password" | "database" | "url_params" | "ssl" | "connection_string"> &
  Partial<Pick<ConnectionConfig, "name" | "driver_profile" | "driver_label" | "default_schema" | "oracle_connection_type" | "external_config" | "etcd_endpoints" | "redis_connection_mode" | "redis_cluster_nodes" | "redis_sentinel_nodes" | "redis_sentinel_master" | "transport_layers">>;

export interface ConnectionSummaryCopyOptions {
  /** Overrides `config.database` (e.g. when copying from a specific database node). */
  database?: string;
  includePassword?: boolean;
  labels: Record<ConnectionSummaryField, string>;
  sslEnabledLabel?: string;
}

function isLocalFileConnection(config: ConnectionSummaryCopyConfig): boolean {
  const dbType = config.db_type;
  if (dbType === "sqlite" || dbType === "duckdb" || dbType === "access") return true;
  if (dbType === "h2" && Number(config.port) === 0 && !config.connection_string?.trim()) return true;
  return false;
}

function connectionTypeDisplayLabel(config: ConnectionSummaryCopyConfig): string {
  const entry = databaseManifestEntry(config.db_type);
  const profile = config.driver_profile?.trim().toLowerCase();
  if (profile && entry?.driverProfiles?.length) {
    const matched = entry.driverProfiles.find((item) => item.profile.toLowerCase() === profile);
    if (matched?.label) return matched.label;
  }
  const explicit = config.driver_label?.trim();
  if (explicit) return explicit;
  return entry?.label ?? config.db_type;
}

function resolveHostValue(config: ConnectionSummaryCopyConfig): string {
  const host = config.host?.trim() ?? "";
  if (host) return host;
  if (config.db_type === "etcd" && config.etcd_endpoints?.trim()) return config.etcd_endpoints.trim();
  if (config.db_type === "redis") {
    if (config.redis_connection_mode === "cluster" && config.redis_cluster_nodes?.trim()) return config.redis_cluster_nodes.trim();
    if (config.redis_connection_mode === "sentinel" && config.redis_sentinel_nodes?.trim()) return config.redis_sentinel_nodes.trim();
  }
  return "";
}

function resolveDatabaseValue(config: ConnectionSummaryCopyConfig, options?: Pick<ConnectionSummaryCopyOptions, "database">): string {
  const raw = options?.database?.trim() || config.database?.trim() || "";
  if (raw && config.db_type === "redis") return effectiveRedisDatabaseIndex(raw);
  return raw;
}

function usablePlainPassword(value: string | undefined): string {
  if (!value || isSavedCredential(value)) return "";
  return value;
}

function usesElasticsearchApiKey(config: ConnectionSummaryCopyConfig): boolean {
  return config.db_type === "elasticsearch" && elasticsearchAuthTypeFromConfig(config.external_config) === "apiKey";
}

function redactUrlParams(raw: string, config: ConnectionSummaryCopyConfig): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const document = parseConnectionParameters(trimmed, connectionParameterSyntax(config));
  let body = "";
  for (let index = 0; index < document.tokens.length; index++) {
    const token = document.tokens[index];
    const separator = index === 0 ? "" : token.separator;
    const entry = token.original;
    if (entry && entry.hasEquals && (parameterIsSecret(entry.key) || parameterIsSecret(token.rawKey))) {
      body += `${separator}${token.rawKey}=***`;
    } else {
      body += `${separator}${token.raw}`;
    }
  }
  return `${document.prefix}${body}`;
}

function enabledSshLayers(config: ConnectionSummaryCopyConfig): SshTunnelConfig[] {
  if (!Array.isArray(config.transport_layers)) return [];
  return config.transport_layers.filter((layer): layer is { type: "ssh" } & SshTunnelConfig => layer.type === "ssh" && layer.enabled !== false && Boolean(layer.host?.trim()));
}

/**
 * Returns true when copying with `includePassword: true` would expose at least
 * one stored secret (database password, secret URL/connection-string parameter,
 * or enabled inline SSH password) that the password-free summary omits.
 */
export function connectionSummaryHasSecret(config: ConnectionSummaryCopyConfig | undefined): boolean {
  if (!config) return false;
  if (!usesElasticsearchApiKey(config) && usablePlainPassword(config.password)) return true;
  const explicit = config.connection_string?.trim() ?? "";
  if (explicit && redactConnectionStringSecrets(explicit) !== explicit) return true;
  const rawParams = config.url_params?.trim() ?? "";
  if (rawParams && redactUrlParams(rawParams, config) !== rawParams) return true;
  return enabledSshLayers(config).some((layer) => Boolean(usablePlainPassword(layer.password)));
}

export function connectionSummaryCopyFormats(config: ConnectionSummaryCopyConfig | undefined): ConnectionSummaryCopyFormat[] {
  if (!config) return [];
  const hasAnyContent = Boolean(config.name?.trim() || config.db_type || resolveHostValue(config) || config.connection_string?.trim() || config.database?.trim() || config.username?.trim());
  if (!hasAnyContent) return [];
  return connectionSummaryHasSecret(config) ? ["details", "detailsWithPassword"] : ["details"];
}

/**
 * Builds a readable multi-line `Label: Value` summary of a connection's fields
 * so users can paste or share details without URL percent-encoding passwords.
 */
export function buildConnectionSummaryCopy(config: ConnectionSummaryCopyConfig | undefined, options: ConnectionSummaryCopyOptions): string | null {
  if (!config) return null;
  const includePassword = Boolean(options.includePassword);
  const { labels } = options;
  const lines: string[] = [];
  const push = (field: ConnectionSummaryField, value: string | undefined) => {
    const text = value?.trim();
    if (!text) return;
    lines.push(`${labels[field]}: ${text}`);
  };
  const pushVerbatim = (field: ConnectionSummaryField, value: string | undefined) => {
    if (!value) return;
    lines.push(`${labels[field]}: ${value}`);
  };

  push("name", config.name);
  push("type", connectionTypeDisplayLabel(config));

  const host = resolveHostValue(config);
  if (isLocalFileConnection(config)) {
    push("filePath", host);
  } else {
    push("host", host);
    if (Number(config.port) > 0 && !host.includes(",") && !host.includes("://")) {
      push("port", String(config.port));
    }
  }

  push("database", resolveDatabaseValue(config, options));
  push("schema", config.default_schema);
  if (!usesElasticsearchApiKey(config)) {
    push("username", config.username);
    if (includePassword) {
      pushVerbatim("password", usablePlainPassword(config.password));
    }
  }

  const explicit = config.connection_string?.trim() ?? "";
  if (explicit) {
    push("connectionString", includePassword ? explicit : redactConnectionStringSecrets(explicit));
  }

  const rawParams = config.url_params?.trim() ?? "";
  if (rawParams) {
    push("urlParams", includePassword ? rawParams : redactUrlParams(rawParams, config));
  }

  if (config.ssl) {
    push("ssl", options.sslEnabledLabel ?? "Enabled");
  }

  for (const layer of enabledSshLayers(config)) {
    push("sshHost", layer.host);
    if (Number(layer.port) > 0) push("sshPort", String(layer.port));
    push("sshUser", layer.user);
    if (includePassword) {
      pushVerbatim("sshPassword", usablePlainPassword(layer.password));
    }
  }

  return lines.length > 0 ? lines.join("\n") : null;
}
