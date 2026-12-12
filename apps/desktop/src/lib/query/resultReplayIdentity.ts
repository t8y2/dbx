import type { ConnectionConfig } from "@/types/database";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";

const REPLAY_IDENTITY_VERSION = "v1";

/** Only direct endpoints whose routing and login are visible can be proven here. */
export function resultReplayTargetIdentity(config: ConnectionConfig | undefined, target: MultiDbExecutionTarget): string | undefined {
  if (!config || config.id !== target.connectionId) return;
  if (
    config.db_type === "jdbc" ||
    config.db_type === "plugin" ||
    config.connection_string?.trim() ||
    config.url_params?.trim() ||
    config.init_script?.trim() ||
    config.transport_layers?.length ||
    config.agent_java_options?.length ||
    config.jdbc_driver_class?.trim() ||
    config.jdbc_driver_paths?.length ||
    config.external_config ||
    Object.keys(config.connection_secrets ?? {}).length ||
    config.attached_databases?.length ||
    config.oracle_connection_type === "tns" ||
    config.oracle_oci_tns_admin?.trim() ||
    config.client_cert_path ||
    config.client_key_path
  ) {
    return;
  }
  const host = config.host?.trim();
  if (!host || typeof config.username !== "string" || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535) return;
  if (config.db_type === "sqlite") {
    if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(host)) return;
  } else if (!/^(?:[A-Za-z0-9_.-]+|[A-Fa-f0-9:]+|\[[A-Fa-f0-9:]+\])$/.test(host)) {
    return;
  }
  return JSON.stringify([
    REPLAY_IDENTITY_VERSION,
    config.id,
    config.db_type,
    config.driver_profile,
    host,
    config.port,
    config.username,
    config.database,
    config.default_schema,
    config.oracle_connection_type,
    config.sysdba === true,
    config.ssl === true,
    config.gbase_server,
    config.informix_server,
    target.database,
    target.catalog,
    target.schema,
  ]);
}

export async function hashResultReplayTarget(identity: string | undefined): Promise<string | undefined> {
  if (identity === undefined) return;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${REPLAY_IDENTITY_VERSION}:${hex}`;
  } catch {
    // An environment without Web Crypto cannot establish a replay proof.
    return;
  }
}
