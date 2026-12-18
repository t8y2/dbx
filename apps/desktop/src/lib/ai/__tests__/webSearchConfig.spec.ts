// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";

import { clearStickyWebSearchEnabled, defaultWebSearchConfig, hasSensitiveWebSearchEndpointData, isValidWebSearchEndpoint, isWebSearchProviderReady, readStickyWebSearchEnabled, resolveWebSearchToggleMode, WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY, writeStickyWebSearchEnabled } from "../webSearchConfig";

describe("webSearchConfig helpers", () => {
  it("default config is disabled and mirrors backend defaults", () => {
    const config = defaultWebSearchConfig();
    expect(config.enabled).toBe(false);
    expect(config.activeProvider).toBe("tavily");
    expect(config.toggleMode).toBe("per_message");
    expect(config.providers.tavily.authMode).toBe("keyless");
    expect(config.providers.tavily.endpoint).toBe("https://api.tavily.com");
    expect(config.providers.exa_mcp).toEqual({ authMode: "anonymous", endpoint: "https://mcp.exa.ai/mcp", apiKey: "" });
    expect(config.providers.deepseek).toEqual({ endpoint: "https://api.deepseek.com", apiKey: "" });
    expect(config.providers.searxng).toEqual({ endpoint: "" });
    expect(config.limits).toEqual({
      maxResults: 5,
      maxSearchCalls: 5,
      maxFetchCalls: 3,
      timeoutSeconds: 20,
      maxFetchChars: 12000,
      maxTotalResultChars: 40000,
    });
  });

  it("validates service endpoint urls", () => {
    expect(isValidWebSearchEndpoint("https://api.tavily.com")).toBe(true);
    expect(isValidWebSearchEndpoint("http://searxng.internal:8080")).toBe(true);
    expect(isValidWebSearchEndpoint("https://mcp.exa.ai/mcp?tools=web_search_exa")).toBe(true);
    expect(isValidWebSearchEndpoint("https://mcp.exa.ai/mcp?exaApiKey=secret")).toBe(false);
    expect(isValidWebSearchEndpoint("https://api.tavily.com?api_key=secret")).toBe(false);
    expect(isValidWebSearchEndpoint("https://api.tavily.com?token=ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(false);
    expect(isValidWebSearchEndpoint(`https://api.tavily.com/${"a".repeat(2048)}`)).toBe(false);
    expect(isValidWebSearchEndpoint("")).toBe(false);
    expect(isValidWebSearchEndpoint("ftp://api.tavily.com")).toBe(false);
    expect(isValidWebSearchEndpoint("https://user:pass@api.tavily.com")).toBe(false);
    expect(isValidWebSearchEndpoint("https://api.example.com/mcp?q=Bearer%20abcdefghijklmno")).toBe(false);
    expect(isValidWebSearchEndpoint("https://api.example.com/mcp?q=Bearer+abcdefghijklmno")).toBe(false);
    expect(isValidWebSearchEndpoint("https://api.example.com/mcp#access_token=secret")).toBe(false);
    expect(isValidWebSearchEndpoint("https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B")).toBe(true);
    expect(isValidWebSearchEndpoint("https://api.example.com/mcp?q=connect%20via%20postgres://app:hunter2@db.example/prod")).toBe(false);
    // Trailing slashes are stripped before counting, matching the backend.
    expect(isValidWebSearchEndpoint(`${"https://api.tavily.com/"}${"a".repeat(2029)}`)).toBe(false);
    const base = "https://example.com/";
    expect(isValidWebSearchEndpoint(base + "😀".repeat(2048 - base.length))).toBe(true);
    expect(isValidWebSearchEndpoint(base + "😀".repeat(2049 - base.length))).toBe(false);
    expect(isValidWebSearchEndpoint("not a url")).toBe(false);
  });

  it("detects sensitive endpoint data without rejecting empty or incomplete drafts", () => {
    expect(hasSensitiveWebSearchEndpointData("")).toBe(false);
    expect(hasSensitiveWebSearchEndpointData("   ")).toBe(false);
    expect(hasSensitiveWebSearchEndpointData("not a complete url")).toBe(false);
    expect(hasSensitiveWebSearchEndpointData("https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa")).toBe(false);
    expect(hasSensitiveWebSearchEndpointData("https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B")).toBe(false);
    expect(hasSensitiveWebSearchEndpointData("http://localhost:8080/")).toBe(false);
    for (const endpoint of [
      "https://mcp.exa.ai/mcp?exaApiKey=example-secret",
      "https://api.deepseek.com?access_token=token-value",
      "https://api.example.com/mcp?q=Bearer%20abcdefghijklmno",
      "https://api.example.com/mcp?q=Bearer+abcdefghijklmno",
      "https://api.example.com/mcp#password=hunter2",
      "https://user:pass@api.example.com",
      "https://user@api.example.com",
      "https://api.example.com/mcp?q=postgresql://app:hunter2@db.example/prod",
      "https://api.example.com/mcp?x=sk-proj-abcdefghijklmnopqrstuvwx",
      "not a url password=hunter2",
    ]) {
      expect(hasSensitiveWebSearchEndpointData(endpoint), endpoint).toBe(true);
    }
  });

  it("requires enabled config with a configured provider", () => {
    const disabled = defaultWebSearchConfig();
    expect(isWebSearchProviderReady(disabled)).toBe(false);

    const keyless = { ...disabled, enabled: true };
    expect(isWebSearchProviderReady(keyless)).toBe(true);

    const apiKeyMissing = {
      ...disabled,
      enabled: true,
      providers: { ...disabled.providers, tavily: { ...disabled.providers.tavily, authMode: "api_key" as const, apiKey: "  " } },
    };
    expect(isWebSearchProviderReady(apiKeyMissing)).toBe(false);

    const apiKeySet = {
      ...apiKeyMissing,
      providers: { ...apiKeyMissing.providers, tavily: { ...apiKeyMissing.providers.tavily, apiKey: "tvly-secret" } },
    };
    expect(isWebSearchProviderReady(apiKeySet)).toBe(true);

    const invalidEndpoint = {
      ...keyless,
      providers: { ...keyless.providers, tavily: { ...keyless.providers.tavily, endpoint: "ftp://bad" } },
    };
    expect(isWebSearchProviderReady(invalidEndpoint)).toBe(false);

    // Exa MCP: anonymous works by default, api_key requires a key.
    const exaAnonymous = { ...keyless, activeProvider: "exa_mcp" as const };
    expect(isWebSearchProviderReady(exaAnonymous)).toBe(true);
    const exaKeyMissing = {
      ...exaAnonymous,
      providers: { ...exaAnonymous.providers, exa_mcp: { ...exaAnonymous.providers.exa_mcp, authMode: "api_key" as const, apiKey: "" } },
    };
    expect(isWebSearchProviderReady(exaKeyMissing)).toBe(false);
    const exaKeySet = {
      ...exaKeyMissing,
      providers: { ...exaKeyMissing.providers, exa_mcp: { ...exaKeyMissing.providers.exa_mcp, apiKey: "exa-secret" } },
    };
    expect(isWebSearchProviderReady(exaKeySet)).toBe(true);
    const exaBadEndpoint = {
      ...exaAnonymous,
      providers: { ...exaAnonymous.providers, exa_mcp: { ...exaAnonymous.providers.exa_mcp, endpoint: "not a url" } },
    };
    expect(isWebSearchProviderReady(exaBadEndpoint)).toBe(false);

    // DeepSeek: endpoint + API key required.
    const deepseekMissing = { ...keyless, activeProvider: "deepseek" as const };
    expect(isWebSearchProviderReady(deepseekMissing)).toBe(false);
    const deepseekSet = {
      ...deepseekMissing,
      providers: { ...deepseekMissing.providers, deepseek: { ...deepseekMissing.providers.deepseek, apiKey: "sk-secret" } },
    };
    expect(isWebSearchProviderReady(deepseekSet)).toBe(true);
    const deepseekBadEndpoint = {
      ...deepseekSet,
      providers: { ...deepseekSet.providers, deepseek: { ...deepseekSet.providers.deepseek, endpoint: "ftp://bad" } },
    };
    expect(isWebSearchProviderReady(deepseekBadEndpoint)).toBe(false);

    // SearXNG: an explicit valid endpoint is required.
    const searxngDefault = { ...keyless, activeProvider: "searxng" as const };
    expect(isWebSearchProviderReady(searxngDefault)).toBe(false);
    const searxngSet = {
      ...searxngDefault,
      providers: { ...searxngDefault.providers, searxng: { endpoint: "http://localhost:8080" } },
    };
    expect(isWebSearchProviderReady(searxngSet)).toBe(true);
    expect(isWebSearchProviderReady({ ...keyless, version: 2 })).toBe(false);
    const longTavilyKey = {
      ...keyless,
      providers: {
        ...keyless.providers,
        tavily: { ...keyless.providers.tavily, authMode: "api_key" as const, apiKey: "k".repeat(513) },
      },
    };
    expect(isWebSearchProviderReady(longTavilyKey)).toBe(false);
    const longDeepSeekKey = {
      ...deepseekSet,
      providers: {
        ...deepseekSet.providers,
        deepseek: { ...deepseekSet.providers.deepseek, apiKey: "k".repeat(513) },
      },
    };
    expect(isWebSearchProviderReady(longDeepSeekKey)).toBe(false);
    const longEndpoint = {
      ...searxngSet,
      providers: { ...searxngSet.providers, searxng: { endpoint: `https://searx.example/${"a".repeat(2048)}` } },
    };
    expect(isWebSearchProviderReady(longEndpoint)).toBe(false);
    expect(isWebSearchProviderReady(null)).toBe(false);
  });

  it("normalizes toggle mode and persists the sticky toggle preference locally", () => {
    expect(resolveWebSearchToggleMode("sticky")).toBe("sticky");
    expect(resolveWebSearchToggleMode("per_message")).toBe("per_message");
    expect(resolveWebSearchToggleMode(undefined)).toBe("per_message");
    expect(resolveWebSearchToggleMode("bogus")).toBe("per_message");

    localStorage.clear();
    expect(readStickyWebSearchEnabled()).toBe(false);
    writeStickyWebSearchEnabled(true);
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");
    expect(readStickyWebSearchEnabled()).toBe(true);
    writeStickyWebSearchEnabled(false);
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
    expect(readStickyWebSearchEnabled()).toBe(false);
    writeStickyWebSearchEnabled(true);
    clearStickyWebSearchEnabled();
    expect(readStickyWebSearchEnabled()).toBe(false);
  });
});
