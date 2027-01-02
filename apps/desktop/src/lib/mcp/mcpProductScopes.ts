import type { ConnectionConfig } from "@/types/database";
import type { MqAdminConfig } from "@/types/mq";

type ProductConnection = Pick<ConnectionConfig, "db_type" | "external_config">;

export interface McpProductScope {
  kind: string;
  titleKey: string;
}

/** Kafka, Pulsar, RocketMQ and RabbitMQ share the `mq` connection type. */
export function isRabbitMqConnection(connection: ProductConnection): boolean {
  return connection.db_type === "mq" && (connection.external_config as Partial<MqAdminConfig> | undefined)?.systemKind === "rabbitmq";
}

/**
 * Sub-scope of a built-in product provider that the server enforces per call
 * (mirrors `builtin_scope_kind` in `dbx_core::plugin_mcp`). Consul's datacenter
 * is the connection's own setting, so it has none here.
 */
export function mcpProductScope(connection: ProductConnection): McpProductScope | null {
  if (connection.db_type === "nacos") return { kind: "namespace", titleKey: "settings.mcpAccessTreeNacosNamespace" };
  if (isRabbitMqConnection(connection)) return { kind: "queue", titleKey: "settings.mcpBrowser.resourceKind.queue" };
  return null;
}
