import type { ConnectionConfig } from "@/types/database";

/** Manifest id of the SSH connection provider. */
export const SSH_CONNECTION_PLUGIN_ID = "io.dbx.ssh";
/** `connection-provider` database type offered by that plugin. */
export const SSH_CONNECTION_PLUGIN_TYPE = "ssh";

/**
 * Why a saved SSH connection cannot drive a tunnel layer. The keys are stable
 * identifiers; the connection dialog maps them to localized text.
 */
export type SshConnectionSourceBlockReason = "notSshConnection" | "self" | "protocol" | "ownTunnel" | "jumpHosts" | "passwordCommand" | "passphraseCommand" | "passwordNotSaved" | "inlinePrivateKey" | "missingKeyPath";

export interface SshConnectionSourceOption {
  id: string;
  /** Connection name, falling back to the `user@host:port` summary. */
  name: string;
  summary: string;
  /** `null` when the connection can be used as a jump host. */
  blockReason: SshConnectionSourceBlockReason | null;
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Saved connections the SSH plugin can dial directly as a hop. */
export function isSshPluginConnection(connection: ConnectionConfig): boolean {
  return connection.plugin_id === SSH_CONNECTION_PLUGIN_ID && connection.plugin_connection_type === SSH_CONNECTION_PLUGIN_TYPE;
}

export function sshConnectionSourceSummary(connection: ConnectionConfig): string {
  const user = typeof connection.username === "string" ? connection.username.trim() : "";
  const host = typeof connection.host === "string" ? connection.host.trim() : "";
  const port = Number(connection.port) || 22;
  return `${user ? `${user}@` : ""}${host}:${port}`;
}

function hasJumpHosts(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return text(value).length > 0;
}

/**
 * Returns the reason this connection cannot act as a jump host, or `null` when
 * it can. Mirrors the backend resolver: the same credentials a tunnel layer
 * could not obtain (local commands, inline key content) are reported here so
 * the option is greyed out instead of failing at connect time.
 */
export function sshConnectionSourceBlockReason(connection: ConnectionConfig, targetConnectionId: string | undefined): SshConnectionSourceBlockReason | null {
  if (!isSshPluginConnection(connection)) return "notSshConnection";
  if (targetConnectionId && connection.id === targetConnectionId) return "self";

  const external = plainObject(connection.external_config);
  const protocol = text(external.protocol).toLowerCase();
  if (protocol && protocol !== "ssh") return "protocol";
  if ((connection.transport_layers ?? []).some((layer) => layer?.enabled !== false)) return "ownTunnel";
  if (hasJumpHosts(external.jump_hosts)) return "jumpHosts";

  const authentication = text(external.authentication) || "password";
  const usesKey = authentication === "private-key" || authentication === "private-key-password" || authentication === "auto";
  const usesPassword = authentication === "password" || authentication === "private-key-password" || authentication === "auto";

  if (usesPassword && text(external.password_source) === "command") return "passwordCommand";
  // Without a saved password the credential lives only in the session store,
  // which the tunnel resolver cannot read.
  if (usesPassword && connection.save_password === false && !text(connection.password)) return "passwordNotSaved";

  if (usesKey) {
    const secrets = plainObject(connection.connection_secrets);
    const keyPath = text(external.private_key_path);
    const inlineKey = text(secrets.private_key) || text(external.private_key);
    if (!keyPath && inlineKey) return "inlinePrivateKey";
    if (!keyPath) return "missingKeyPath";
    if (text(external.passphrase_command) && !text(secrets.private_key_passphrase)) return "passphraseCommand";
  }

  return null;
}

/** Every saved SSH connection, marked usable or not, ordered by name. */
export function sshConnectionSourceOptions(connections: readonly ConnectionConfig[], targetConnectionId: string | undefined): SshConnectionSourceOption[] {
  return connections
    .filter(isSshPluginConnection)
    .map((connection) => {
      const summary = sshConnectionSourceSummary(connection);
      const name = typeof connection.name === "string" && connection.name.trim() ? connection.name.trim() : summary;
      return { id: connection.id, name, summary, blockReason: sshConnectionSourceBlockReason(connection, targetConnectionId) };
    })
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
}
