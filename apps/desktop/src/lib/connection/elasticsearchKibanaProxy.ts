export type ElasticsearchConnectionMode = "direct" | "kibana";
export type ElasticsearchAuthType = "basic" | "apiKey";

export interface ElasticsearchExternalConfig {
  /** API keys use the encrypted main password slot; no credential is stored here. */
  authType?: ElasticsearchAuthType;
  mode?: "kibana" | "direct";
  kibanaBasePath?: string;
  /** GET path for connect/test/health. Empty means GET /. */
  connectivityCheckPath?: string;
  /** When true, skip the connectivity check entirely (test/open never probes). */
  connectivityCheckDisabled?: boolean;
  /** Explicit TLS certificate verification toggle; always saved so false overrides the legacy SSL-skip behavior. */
  skipVerify?: boolean;
  /** Regex collapsing rolling/time-series index suffixes into a `*` pattern. Empty → default; "off" → no grouping. */
  indexGroupingPattern?: string;
}

function externalConfigRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function normalizeKibanaBasePath(value: string): string {
  const path = value.trim().replace(/^\/+|\/+$/g, "");
  return path ? `/${path}` : "";
}

/** Normalize a connectivity-check path. Empty → "" (driver defaults to GET /). */
export function normalizeElasticsearchConnectivityCheckPath(value: string): string {
  const raw = value.trim();
  if (!raw) return "";
  const line = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const withoutMethod = line.replace(/^GET\s+/i, "").trim();
  if (!withoutMethod || withoutMethod === "/") return "";
  return withoutMethod.startsWith("/") ? withoutMethod : `/${withoutMethod}`;
}

export function elasticsearchAuthTypeFromConfig(value: unknown): ElasticsearchAuthType {
  return externalConfigRecord(value).authType === "apiKey" ? "apiKey" : "basic";
}

export function elasticsearchConnectionModeFromConfig(value: unknown): ElasticsearchConnectionMode {
  const config = externalConfigRecord(value);
  return config.mode === "kibana" ? "kibana" : "direct";
}

export function elasticsearchKibanaBasePathFromConfig(value: unknown): string {
  if (elasticsearchConnectionModeFromConfig(value) !== "kibana") return "";
  const config = externalConfigRecord(value);
  const path = config.kibanaBasePath;
  return typeof path === "string" ? normalizeKibanaBasePath(path) : "";
}

export function elasticsearchConnectivityCheckPathFromConfig(value: unknown): string {
  const config = externalConfigRecord(value);
  const path = config.connectivityCheckPath;
  return typeof path === "string" ? normalizeElasticsearchConnectivityCheckPath(path) : "";
}

function readBooleanFlag(value: unknown): boolean | undefined {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") return false;
  return undefined;
}

export function elasticsearchConnectivityCheckDisabledFromConfig(value: unknown): boolean {
  return readBooleanFlag(externalConfigRecord(value).connectivityCheckDisabled) === true;
}

/** 外部配置里显式保存的开关；缺省或无法识别时为 undefined，回退到 URL 参数 / SSL/TLS 旧行为。 */
export function elasticsearchSkipVerifyFromConfig(value: unknown): boolean | undefined {
  return readBooleanFlag(externalConfigRecord(value).skipVerify);
}

/** 解析 URL 参数里显式的校验开关，重复参数与互相矛盾的多个参数以最后一次出现为准（与驱动一致）。 */
export function elasticsearchUrlParamsSkipVerify(params: string | undefined): boolean | undefined {
  let decision: boolean | undefined;
  for (const pair of (params || "").trim().replace(/^\?/, "").split("&")) {
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    const key = pair.slice(0, separator).trim().toLowerCase();
    const value = pair
      .slice(separator + 1)
      .trim()
      .toLowerCase();
    let skip: boolean | undefined;
    if (key === "sslmode") {
      if (value === "disable" || value === "allow") skip = true;
      else if (value === "require" || value === "verify-ca" || value === "verify-full" || value === "verify_identity") skip = false;
    } else if (key === "tlsverify" || key === "verify") {
      const verify = readBooleanFlag(value);
      skip = verify === undefined ? undefined : !verify;
    } else if (key === "insecure" || key === "accept_invalid_certs") {
      skip = readBooleanFlag(value);
    }
    if (skip !== undefined) decision = skip;
  }
  return decision;
}

/**
 * 与驱动 `elasticsearch_accept_invalid_certs_with_config` 同序：
 * 1. 外部配置显式开关 `skipVerify`（true/false 都生效）；
 * 2. URL 参数里显式的校验开关；
 * 3. 旧行为：勾选 SSL/TLS 时跳过校验。
 */
export function elasticsearchSkipVerifyEnabled(config: { ssl?: boolean; url_params?: string; external_config?: unknown }): boolean {
  const explicit = elasticsearchSkipVerifyFromConfig(config.external_config);
  if (explicit !== undefined) return explicit;
  const fromParams = elasticsearchUrlParamsSkipVerify(config.url_params);
  if (fromParams !== undefined) return fromParams;
  return config.ssl === true;
}

export function elasticsearchIndexGroupingPatternFromConfig(value: unknown): string {
  const config = externalConfigRecord(value);
  const pattern = config.indexGroupingPattern;
  return typeof pattern === "string" ? pattern.trim() : "";
}

export function buildElasticsearchExternalConfig(
  mode: ElasticsearchConnectionMode,
  kibanaBasePath: string,
  connectivityCheckPath = "",
  indexGroupingPattern = "",
  connectivityCheckDisabled = false,
  authType: ElasticsearchAuthType = "basic",
  skipVerify = false,
): ElasticsearchExternalConfig | undefined {
  const checkPath = normalizeElasticsearchConnectivityCheckPath(connectivityCheckPath);
  const grouping = indexGroupingPattern.trim();
  if (mode !== "kibana") {
    const config: ElasticsearchExternalConfig = {};
    if (authType === "apiKey") config.authType = authType;
    // 显式保存 true/false：打开 SSL/TLS 后取消勾选要能覆盖驱动的旧默认行为。
    config.skipVerify = skipVerify;
    if (checkPath) config.connectivityCheckPath = checkPath;
    if (connectivityCheckDisabled) config.connectivityCheckDisabled = true;
    if (grouping) config.indexGroupingPattern = grouping;
    return config;
  }
  const normalizedPath = normalizeKibanaBasePath(kibanaBasePath);
  const config: ElasticsearchExternalConfig = { mode: "kibana" };
  if (authType === "apiKey") config.authType = authType;
  config.skipVerify = skipVerify;
  if (normalizedPath) config.kibanaBasePath = normalizedPath;
  if (checkPath) config.connectivityCheckPath = checkPath;
  if (connectivityCheckDisabled) config.connectivityCheckDisabled = true;
  if (grouping) config.indexGroupingPattern = grouping;
  return config;
}
