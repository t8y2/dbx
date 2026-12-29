import type { ConnectionConfig, PluginFormField, PluginFormFieldValue, TransportLayerConfig } from "@/types/database";
import type { MqttConnectionConfig } from "@/types/mqtt";
import { isSavedCredential } from "@/lib/security/passwordViewer";
import { pluginFieldIsRequired } from "@/lib/plugins/pluginFieldConditions";
import { sqlServerUsesWindowsAuthentication } from "@/lib/connection/sqlServerAuthentication";

type PasswordAuthenticationConfig = Pick<ConnectionConfig, "db_type" | "driver_profile" | "url_params">;

function hiveServerUrlParams(urlParams?: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const part of (urlParams || "").replace(/^[?&;]+|[?&;]+$/g, "").split(/[;&]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const equals = trimmed.indexOf("=");
    const key = (equals < 0 ? trimmed : trimmed.slice(0, equals)).trim().toLowerCase();
    const value = (equals < 0 ? "" : trimmed.slice(equals + 1)).trim();
    if (key) params.set(key, value);
  }
  return params;
}

export function connectionUsesPasswordlessAuthentication(config: PasswordAuthenticationConfig): boolean {
  // Keep imported Windows configurations passwordless too: unsupported platforms/drivers
  // must report the auth-mode error, not ask for an unrelated SQL login password.
  if (sqlServerUsesWindowsAuthentication(config)) return true;
  const profile = config.driver_profile || config.db_type;
  const isImpala = config.db_type === "impala" || profile === "impala";
  const isKyuubi = config.db_type === "kyuubi" || profile === "kyuubi";
  if (!isImpala && !isKyuubi) return false;

  const params = hiveServerUrlParams(config.url_params);
  if (params.get("principal")) return false;
  const auth = (params.get("auth") || (isKyuubi ? "none" : "nosasl")).toLowerCase();
  return isKyuubi ? auth === "none" || auth === "nosasl" : auth === "nosasl";
}

export function connectionNeedsPasswordPrompt(config: ConnectionConfig): boolean {
  if (config.db_type === "mqtt") {
    const mqttConfig = config.external_config as Partial<MqttConnectionConfig> | undefined;
    // Certificate auth carries any optional broker credentials in external_config.auth.
    if (mqttConfig?.auth?.kind === "certificate") return false;
  }
  return config.save_password === false && (!config.password || isSavedCredential(config.password)) && !connectionUsesPasswordlessAuthentication(config);
}

/**
 * Manifest-driven re-check for plugin connections. The shared prompt can only
 * collect a field bound to `password`, so it applies only when the plugin's
 * manifest marks that field required for the connection's current
 * external_config. Auth modes that do not consume a login password (e.g. SSH
 * private key / agent) declare no matching `required_when` and must connect
 * without the prompt, even when save_password is disabled and no password is
 * stored.
 */
export function pluginConnectionNeedsPasswordPrompt(fields: readonly PluginFormField[], externalConfig: unknown): boolean {
  const passwordFields = fields.filter((field) => field.binding === "password");
  if (!passwordFields.length) return false;
  const readValue = (key: string): PluginFormFieldValue => {
    const stored = isRecord(externalConfig) ? (externalConfig[key] as PluginFormFieldValue) : undefined;
    return stored !== undefined ? stored : (fields.find((candidate) => candidate.key === key)?.default ?? undefined);
  };
  return passwordFields.some((field) => pluginFieldIsRequired(field, readValue));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTransportLayerRoute(layer: TransportLayerConfig): string {
  const profileId = (layer.profile_id || "").trim();
  if (profileId) {
    return JSON.stringify([layer.type, "profile", profileId]);
  }
  if (layer.type === "ssh") {
    return JSON.stringify(["ssh", (layer.host || "").trim().toLowerCase(), Number(layer.port || 22), (layer.user || "").trim()]);
  }
  if (layer.type === "proxy") {
    return JSON.stringify(["proxy", layer.proxy_type || "socks5", (layer.host || "").trim().toLowerCase(), Number(layer.port || 1080), (layer.username || "").trim()]);
  }
  return JSON.stringify(["http_tunnel", (layer.url || "").trim(), layer.protocol || "dbx_tcp"]);
}

function enabledTransportRouteSignature(config: Pick<ConnectionConfig, "transport_layers">): string {
  const layers = (config.transport_layers ?? []).filter((layer) => layer.enabled !== false);
  return JSON.stringify(layers.map(normalizeTransportLayerRoute));
}

/**
 * Checks whether a draft connection config still targets the same database
 * account as the saved connection config, so an in-dialog password reset may
 * immediately sync back into the saved entry without overwriting a different
 * account's stored credential if the user later cancels editing.
 */
export function isSameConnectionPasswordTarget(saved: ConnectionConfig, draft: ConnectionConfig): boolean {
  if (saved.db_type !== draft.db_type) return false;
  if ((saved.host || "").trim().toLowerCase() !== (draft.host || "").trim().toLowerCase()) return false;
  if (Number(saved.port || 0) !== Number(draft.port || 0)) return false;
  if ((saved.username || "").trim() !== (draft.username || "").trim()) return false;
  if ((saved.connection_string || "").trim() !== (draft.connection_string || "").trim()) return false;
  if (saved.db_type === "oracle") {
    // One Oracle listener can host multiple independent PDBs/SIDs with separate user accounts.
    if ((saved.oracle_connection_type || "service_name") !== (draft.oracle_connection_type || "service_name")) return false;
    if ((saved.database || "").trim().toLowerCase() !== (draft.database || "").trim().toLowerCase()) return false;
    if (Boolean(saved.sysdba) !== Boolean(draft.sysdba)) return false;
    // TNS aliases and Thin URL options can redirect the connection to another database.
    if ((saved.driver_profile || "").trim() !== (draft.driver_profile || "").trim()) return false;
    if ((saved.oracle_oci_tns_admin || "").trim() !== (draft.oracle_oci_tns_admin || "").trim()) return false;
    if ((saved.url_params || "").trim() !== (draft.url_params || "").trim()) return false;
  }
  return enabledTransportRouteSignature(saved) === enabledTransportRouteSignature(draft);
}
