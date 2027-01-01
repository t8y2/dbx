import { hasEnabledTransportLayers } from "@/lib/backend/connectionTransport";
import type { ConnectionConfig } from "@/types/database";

// 仅继承强制加密的模式。MySQL 表单用三个开关表示校验级别，完整匹配以免混入其它连接参数。
const protectedTlsParams = {
  postgres: ["sslmode=require", "sslmode=verify-ca", "sslmode=verify-full"],
  mysql: ["ssl-mode=required", "ssl-mode=verify_ca", "ssl-mode=verify_identity", "require_ssl=true&verify_ca=false&verify_identity=false", "require_ssl=true&verify_ca=true&verify_identity=false", "require_ssl=true&verify_ca=true&verify_identity=true"],
};

function directAccountSettings(config: ConnectionConfig) {
  if (config.one_time || (config.db_type !== "postgres" && config.db_type !== "mysql")) return;
  if (config.driver_profile && config.driver_profile !== config.db_type) return;
  // 同一端口经过不同隧道或连接串可能到达不同服务器，不能仅靠地址合并这些账号。
  if (hasEnabledTransportLayers(config) || config.connection_string?.trim() || config.client_cert_path || config.client_key_path || config.external_config) return;
  const host = config.host.trim().toLowerCase();
  if (!host || /[\s,@/\\?#=;]/.test(host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return;
  if (!config.url_params?.trim()) return { host };
  const params = config.db_type === "mysql" ? config.url_params.replace(/^sslmode=/, "ssl-mode=") : config.url_params;
  const tlsParam = protectedTlsParams[config.db_type].find((param) => param === params);
  return tlsParam ? { host, tlsParam } : undefined;
}

export function directAccountEndpoint(config: ConnectionConfig | undefined): string | undefined {
  if (!config) return;
  const settings = directAccountSettings(config);
  if (!settings) return;
  const endpoint = [config.db_type, settings.host, config.port, !!config.ssl, config.ca_cert_path || ""];
  if (settings.tlsParam) endpoint.push(settings.tlsParam);
  return JSON.stringify(endpoint);
}

export function newAccountFields(source: ConnectionConfig) {
  const tlsParam = directAccountSettings(source)?.tlsParam;
  // 新账号只继承直连地址和保护设置。凭据、默认库、初始化脚本均由用户独立配置。
  return {
    host: source.host,
    port: source.port,
    ssl: !!source.ssl,
    ...(tlsParam ? { url_params: tlsParam } : {}),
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
