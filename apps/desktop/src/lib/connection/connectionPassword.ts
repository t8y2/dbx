import type { ConnectionConfig, PluginFormField, PluginFormFieldValue } from "@/types/database";
import type { MqttConnectionConfig } from "@/types/mqtt";
import type { MqAdminConfig } from "@/types/mq";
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
  const activeMq = activeMqConfig(config);
  if (activeMq && activeMq.auth?.kind !== "basic") return false;
  const password = activeMq ? activeMq.auth?.password : config.password;
  return config.save_password === false && (!password || isSavedCredential(password)) && !connectionUsesPasswordlessAuthentication(config);
}

function activeMqConfig(config: ConnectionConfig): Partial<MqAdminConfig> | undefined {
  if (config.db_type !== "mq") return undefined;
  const external = config.external_config as Partial<MqAdminConfig> | undefined;
  return external?.systemKind === "activemq" ? external : undefined;
}

export function activeMqBasicPassword(config: ConnectionConfig): string | undefined {
  const auth = activeMqConfig(config)?.auth;
  return auth?.kind === "basic" ? auth.password : undefined;
}

export function withConnectionPassword(config: ConnectionConfig, password: string): ConnectionConfig {
  const activeMq = activeMqConfig(config);
  if (activeMq?.auth?.kind !== "basic") return { ...config, password };
  return { ...config, password: "", external_config: { ...activeMq, auth: { ...activeMq.auth, password } } };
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
