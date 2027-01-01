import { hasEnabledTransportLayers } from "@/lib/backend/connectionTransport";
import type { ConnectionConfig } from "@/types/database";

export function directAccountEndpoint(config: ConnectionConfig | undefined): string | undefined {
  if (!config || config.one_time || (config.db_type !== "postgres" && config.db_type !== "mysql")) return;
  if (config.driver_profile && config.driver_profile !== config.db_type) return;
  // 同一端口经过不同隧道或连接串可能到达不同服务器，不能仅靠地址合并这些账号。
  if (hasEnabledTransportLayers(config) || config.connection_string?.trim() || config.url_params?.trim() || config.client_cert_path || config.client_key_path || config.external_config) return;
  const host = config.host.trim().toLowerCase();
  if (!host || /[\s,@/\\?#=;]/.test(host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return;
  return JSON.stringify([config.db_type, host, config.port, !!config.ssl, config.ca_cert_path || ""]);
}

export function newAccountFields(source: ConnectionConfig) {
  // 新账号只继承直连地址和保护设置。凭据、默认库、初始化脚本均由用户独立配置。
  return {
    host: source.host,
    port: source.port,
    ssl: !!source.ssl,
    ca_cert_path: source.ca_cert_path || "",
    username: "",
    password: "",
    database: "",
    save_password: false,
    read_only: !!source.read_only,
    is_production: !!source.is_production,
    production_databases: [...(source.production_databases ?? [])],
    production_badge_scope: source.production_badge_scope ?? ("database" as const),
    watermark: source.watermark ? { ...source.watermark } : undefined,
  };
}
