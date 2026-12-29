import type { MqAdminConfig, MqAuth, MqSystemKind } from "@/types/mq";

export type MqAuthKind = MqAuth["kind"];
export type MqUiAuthKind = MqAuthKind | "kerberos";

const KAFKA_AUTH_KINDS = new Set<MqUiAuthKind>(["none", "basic", "kerberos"]);
const ROCKETMQ_AUTH_KINDS = new Set<MqUiAuthKind>(["none", "basic"]);
const RABBITMQ_AUTH_KINDS = new Set<MqUiAuthKind>(["none", "basic"]);

export function buildRabbitMqManagementAuth(enabled: boolean, username: string, password: string, requiredMessage: string): MqAdminConfig["managementAuth"] {
  //前置校验
  if (!enabled) return undefined;
  if (!username.trim() || !password) throw new Error(requiredMessage);
  return { username: username.trim(), password };
}

/** Only the dual probe reports both labels. Startup and transport errors stay generic. */
export function rabbitMqTestResults(config: Partial<MqAdminConfig> | undefined, error?: string) {
  if (config?.systemKind !== "rabbitmq" || !config.managementAuth) return;
  const statuses = error?.match(/AMQP: (.+?)\r?\nManagement API: (.+)/);
  if (error !== undefined && !statuses) return;
  return [
    { name: "AMQP", ok: !statuses || statuses[1] === "OK" },
    { name: "Management API", ok: !statuses || statuses[2] === "OK" },
  ];
}

export function isMqAuthKindAllowedForSystem(systemKind: MqSystemKind, authKind: MqUiAuthKind): boolean {
  if (systemKind === "kafka") return KAFKA_AUTH_KINDS.has(authKind);
  if (systemKind === "rocketmq") return ROCKETMQ_AUTH_KINDS.has(authKind);
  if (systemKind === "rabbitmq") return RABBITMQ_AUTH_KINDS.has(authKind);
  return authKind !== "kerberos";
}

export function detectMqUiAuthKind({ systemKind, authKind, saslMechanism, jaasConfig }: { systemKind: MqSystemKind; authKind?: MqAuthKind; saslMechanism: string; jaasConfig: string }): MqUiAuthKind {
  if (systemKind === "kafka") {
    if (saslMechanism.toUpperCase() === "GSSAPI" && jaasConfig.includes("Krb5LoginModule")) {
      return "kerberos";
    }
    return authKind === "basic" ? "basic" : "none";
  }
  if (systemKind === "rocketmq") {
    return authKind === "basic" ? "basic" : "none";
  }
  if (systemKind === "rabbitmq") {
    return authKind === "basic" ? "basic" : "none";
  }

  return authKind || "none";
}
