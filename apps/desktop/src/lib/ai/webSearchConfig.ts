import type { WebSearchConfig } from "@/types/ai";

export const DEFAULT_TAVILY_ENDPOINT = "https://api.tavily.com";
/** Broadcast after settings save so an open AiAssistant refreshes availability. */
export const WEB_SEARCH_CONFIG_CHANGED_EVENT = "dbx-web-search-config-changed";

export function defaultWebSearchConfig(): WebSearchConfig {
  return {
    version: 1,
    enabled: false,
    activeProvider: "tavily",
    providers: {
      tavily: {
        authMode: "keyless",
        endpoint: DEFAULT_TAVILY_ENDPOINT,
        apiKey: "",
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
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    return Boolean(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Mirrors the backend's `WebSearchConfig::is_usable()` for the provider set
 * implemented in this release. The backend remains the source of truth.
 */
export function isWebSearchProviderReady(config: WebSearchConfig | null | undefined): boolean {
  if (!config?.enabled) return false;
  if (config.activeProvider !== "tavily") return false;
  const tavily = config.providers?.tavily;
  if (!tavily) return false;
  if (!isValidWebSearchEndpoint(tavily.endpoint)) return false;
  if (tavily.authMode === "api_key") return tavily.apiKey.trim().length > 0;
  return true;
}
