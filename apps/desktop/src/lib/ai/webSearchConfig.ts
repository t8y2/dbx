import type { WebSearchConfig, WebSearchToggleMode } from "@/types/ai";

export const DEFAULT_TAVILY_ENDPOINT = "https://api.tavily.com";
export const DEFAULT_EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
export const DEFAULT_DEEPSEEK_ENDPOINT = "https://api.deepseek.com";
export const DEFAULT_SEARXNG_ENDPOINT_PLACEHOLDER = "http://localhost:8080";
export const MAX_WEB_SEARCH_ENDPOINT_CHARS = 2048;
export const MAX_WEB_SEARCH_API_KEY_CHARS = 512;
/** Broadcast after settings save so an open AiAssistant refreshes availability. */
export const WEB_SEARCH_CONFIG_CHANGED_EVENT = "dbx-web-search-config-changed";
/** Local per-device memory of the composer's sticky toggle state. */
export const WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY = "dbx-ai-web-search-sticky-enabled";

export function resolveWebSearchToggleMode(value: unknown): WebSearchToggleMode {
  return value === "sticky" ? "sticky" : "per_message";
}

export function readStickyWebSearchEnabled(): boolean {
  try {
    return localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeStickyWebSearchEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY, "true");
    else localStorage.removeItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY);
  } catch {
    // Storage unavailable: keep the in-memory toggle state only.
  }
}

export function clearStickyWebSearchEnabled(): void {
  try {
    localStorage.removeItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY);
  } catch {
    // Storage unavailable: nothing to clear.
  }
}

/**
 * Applies the sticky-authorization invalidation rule at the save boundary:
 * only an enabled, usable sticky configuration may keep a stored opt-in.
 * Settings calls this after a successful save so the rule also runs while the
 * AI panel is unmounted.
 */
export function reconcileStickyWebSearchPreference(usable: boolean, toggleMode: unknown): void {
  if (!usable || resolveWebSearchToggleMode(toggleMode) !== "sticky") clearStickyWebSearchEnabled();
}

export interface WebSearchConfigChangedDetail {
  usable: boolean;
  toggleMode: WebSearchToggleMode;
}

/**
 * Secret-free notification for open AI panels after a successful Settings
 * save. `usable` and `toggleMode` let a mounted composer revoke suspended
 * per-message authorization even when an earlier status request is still in
 * flight.
 */
export function dispatchWebSearchConfigChanged(usable: boolean, toggleMode: unknown): void {
  const detail: WebSearchConfigChangedDetail = {
    usable,
    toggleMode: resolveWebSearchToggleMode(toggleMode),
  };
  window.dispatchEvent(new CustomEvent<WebSearchConfigChangedDetail>(WEB_SEARCH_CONFIG_CHANGED_EVENT, { detail }));
}

const SENSITIVE_QUERY_PARAMS = new Set([
  "access_token",
  "access_key",
  "accesskey",
  "api_key",
  "apikey",
  "api-key",
  "auth",
  "authorization",
  "client_secret",
  "key",
  "password",
  "passwd",
  "pwd",
  "session",
  "session_id",
  "sessionid",
  "sig",
  "signature",
  "token",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-signature",
  "x-goog-signature",
]);

// Mirrors `sensitive_patterns` in crates/dbx-core/src/ai/web_search/policy.rs
// so the frontend readiness/validation preview agrees with the backend.
const SENSITIVE_ENDPOINT_PATTERNS: RegExp[] = [
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|mssql|sqlserver|oracle|jdbc|clickhouse|dameng|kingbase|highgo|opengauss|tidb|oceanbase|amqp|kafka):\/\//i,
  /\bjdbc:/i,
  /:\/\/[^\s/@]+:[^\s/@]*@/,
  /\b(?:password|passwd|pwd)\s*[:=]\s*\S+/i,
  /\b(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*\S+/i,
  /\bbearer\s+[a-z0-9._-]{10,}/i,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function containsSensitiveEndpointPattern(text: string): boolean {
  return SENSITIVE_ENDPOINT_PATTERNS.some((pattern) => pattern.test(text));
}

// Mirrors `query_param_is_sensitive`: names only; values are checked with
// the credential patterns above.
function queryParamNameLooksSensitive(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_QUERY_PARAMS.has(lower) || lower.includes("apikey") || lower.includes("api_key") || lower.includes("api-key") || lower.includes("secret") || lower.includes("password") || lower.endsWith("token");
}

// Form-urlencoded query/fragment decoding: literal `+` is a space, while
// `%2B` must stay a literal plus sign.
function decodeFormComponent(value: string): string {
  return decodePercent(value.replace(/\+/g, " "));
}

function endpointParamsLookSensitive(text: string): boolean {
  const start = text.search(/[?#]/);
  if (start < 0) return false;
  for (const part of text.slice(start + 1).split(/[&#]/)) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = decodeFormComponent(part.slice(0, separator));
    const value = decodeFormComponent(part.slice(separator + 1));
    if (queryParamNameLooksSensitive(name) || containsSensitiveEndpointPattern(value) || containsSensitiveEndpointPattern(`${name}=${value}`)) {
      return true;
    }
  }
  return false;
}

/**
 * True when an endpoint string embeds credentials or sensitive query/fragment
 * data. Empty or incomplete drafts are allowed; callers use this to block
 * credential-bearing endpoints for inactive providers before they can be
 * persisted to plaintext settings.
 */
export function hasSensitiveWebSearchEndpointData(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const decoded = decodePercent(trimmed);
  if (containsSensitiveEndpointPattern(trimmed) || containsSensitiveEndpointPattern(decoded)) return true;
  if (endpointParamsLookSensitive(trimmed) || endpointParamsLookSensitive(decoded)) return true;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return true;
  } catch {
    // Incomplete drafts are judged only by the credential patterns above.
  }
  return false;
}

export function defaultWebSearchConfig(): WebSearchConfig {
  return {
    version: 1,
    enabled: false,
    activeProvider: "tavily",
    toggleMode: "per_message",
    providers: {
      tavily: {
        authMode: "keyless",
        endpoint: DEFAULT_TAVILY_ENDPOINT,
        apiKey: "",
      },
      exa_mcp: {
        authMode: "anonymous",
        endpoint: DEFAULT_EXA_MCP_ENDPOINT,
        apiKey: "",
      },
      deepseek: {
        endpoint: DEFAULT_DEEPSEEK_ENDPOINT,
        apiKey: "",
      },
      searxng: {
        endpoint: "",
      },
    },
    limits: {
      maxResults: 5,
      maxSearchCalls: 5,
      maxFetchCalls: 3,
      timeoutSeconds: 20,
      maxFetchChars: 12000,
      maxTotalResultChars: 40000,
    },
  };
}

export function isValidWebSearchEndpoint(raw: string): boolean {
  const trimmed = raw.trim();
  // Match Rust's `trim_end_matches('/')` + `chars().count()` check.
  const normalized = trimmed.replace(/\/+$/, "");
  if (!normalized || Array.from(normalized).length > MAX_WEB_SEARCH_ENDPOINT_CHARS) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (!url.hostname) return false;
    return !hasSensitiveWebSearchEndpointData(trimmed);
  } catch {
    return false;
  }
}

function hasUsableApiKey(raw: string | undefined): boolean {
  const key = (raw ?? "").trim();
  return key.length > 0 && Array.from(key).length <= MAX_WEB_SEARCH_API_KEY_CHARS;
}

/**
 * Mirrors the backend's `WebSearchConfig::is_usable()` for the provider set
 * implemented in this release. The backend remains the source of truth.
 */
export function isWebSearchProviderReady(config: WebSearchConfig | null | undefined): boolean {
  if (!config?.enabled || config.version !== 1) return false;
  const providers = config.providers;
  switch (config.activeProvider) {
    case "tavily": {
      const tavily = providers?.tavily;
      if (!tavily || !isValidWebSearchEndpoint(tavily.endpoint)) return false;
      return tavily.authMode === "api_key" ? hasUsableApiKey(tavily.apiKey) : true;
    }
    case "exa_mcp": {
      const exa = providers?.exa_mcp;
      if (!exa || !isValidWebSearchEndpoint(exa.endpoint)) return false;
      return exa.authMode === "api_key" ? hasUsableApiKey(exa.apiKey) : true;
    }
    case "deepseek": {
      const deepseek = providers?.deepseek;
      if (!deepseek || !isValidWebSearchEndpoint(deepseek.endpoint)) return false;
      return hasUsableApiKey(deepseek.apiKey);
    }
    case "searxng": {
      const searxng = providers?.searxng;
      return Boolean(searxng && isValidWebSearchEndpoint(searxng.endpoint));
    }
    default:
      return false;
  }
}
