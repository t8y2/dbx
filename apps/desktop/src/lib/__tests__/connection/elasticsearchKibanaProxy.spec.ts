import { describe, expect, it } from "vitest";
import { buildElasticsearchExternalConfig, elasticsearchConnectivityCheckDisabledFromConfig, elasticsearchSkipVerifyFromConfig } from "@/lib/connection/elasticsearchKibanaProxy";

describe("Elasticsearch connectivity-check configuration", () => {
  it.each([true, "true", "TRUE", "1", "yes", "YES", "on", "ON"])("reads enabled value %j", (value) => {
    expect(elasticsearchConnectivityCheckDisabledFromConfig({ connectivityCheckDisabled: value })).toBe(true);
  });

  it.each([false, "false", "0", "no", "off", "", 1, null])("rejects disabled value %j", (value) => {
    expect(elasticsearchConnectivityCheckDisabledFromConfig({ connectivityCheckDisabled: value })).toBe(false);
  });

  it("normalizes a legacy string flag when an edited connection is saved", () => {
    const disabled = elasticsearchConnectivityCheckDisabledFromConfig({ connectivityCheckDisabled: " yes " });
    const saved = buildElasticsearchExternalConfig("direct", "", "", "", disabled);

    expect(saved).toEqual({ connectivityCheckDisabled: true });
    expect(elasticsearchConnectivityCheckDisabledFromConfig(saved)).toBe(true);
  });
});

describe("Elasticsearch skip-verify configuration", () => {
  it.each([true, "true", "TRUE", "1", "yes", "on"])("reads enabled value %j", (value) => {
    expect(elasticsearchSkipVerifyFromConfig({ skipVerify: value })).toBe(true);
  });

  it.each([false, "false", "0", "", null, 1])("rejects disabled value %j", (value) => {
    expect(elasticsearchSkipVerifyFromConfig({ skipVerify: value })).toBe(false);
  });

  it("round-trips skipVerify through buildElasticsearchExternalConfig", () => {
    const saved = buildElasticsearchExternalConfig("direct", "", "", "", false, "basic", true);
    expect(saved).toEqual({ skipVerify: true });
    expect(elasticsearchSkipVerifyFromConfig(saved)).toBe(true);
  });
});
