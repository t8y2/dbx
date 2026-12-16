import { describe, expect, it } from "vitest";

import { defaultWebSearchConfig, isValidWebSearchEndpoint, isWebSearchProviderReady } from "../webSearchConfig";

describe("webSearchConfig helpers", () => {
  it("default config is disabled and mirrors backend defaults", () => {
    const config = defaultWebSearchConfig();
    expect(config.enabled).toBe(false);
    expect(config.activeProvider).toBe("tavily");
    expect(config.providers.tavily.authMode).toBe("keyless");
    expect(config.providers.tavily.endpoint).toBe("https://api.tavily.com");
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
    expect(isValidWebSearchEndpoint("")).toBe(false);
    expect(isValidWebSearchEndpoint("ftp://api.tavily.com")).toBe(false);
    expect(isValidWebSearchEndpoint("https://user:pass@api.tavily.com")).toBe(false);
    expect(isValidWebSearchEndpoint("not a url")).toBe(false);
  });

  it("requires enabled config with a configured provider", () => {
    const disabled = defaultWebSearchConfig();
    expect(isWebSearchProviderReady(disabled)).toBe(false);

    const keyless = { ...disabled, enabled: true };
    expect(isWebSearchProviderReady(keyless)).toBe(true);

    const apiKeyMissing = {
      ...disabled,
      enabled: true,
      providers: { tavily: { ...disabled.providers.tavily, authMode: "api_key" as const, apiKey: "  " } },
    };
    expect(isWebSearchProviderReady(apiKeyMissing)).toBe(false);

    const apiKeySet = {
      ...apiKeyMissing,
      providers: { tavily: { ...apiKeyMissing.providers.tavily, apiKey: "tvly-secret" } },
    };
    expect(isWebSearchProviderReady(apiKeySet)).toBe(true);

    const invalidEndpoint = {
      ...keyless,
      providers: { tavily: { ...keyless.providers.tavily, endpoint: "ftp://bad" } },
    };
    expect(isWebSearchProviderReady(invalidEndpoint)).toBe(false);

    const unsupportedProvider = { ...keyless, activeProvider: "searxng" as const };
    expect(isWebSearchProviderReady(unsupportedProvider)).toBe(false);
    expect(isWebSearchProviderReady(null)).toBe(false);
  });
});
