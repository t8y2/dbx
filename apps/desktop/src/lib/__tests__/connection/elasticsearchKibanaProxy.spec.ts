import { describe, expect, it } from "vitest";
import { buildElasticsearchExternalConfig, elasticsearchConnectivityCheckDisabledFromConfig, elasticsearchSkipVerifyEnabled, elasticsearchSkipVerifyFromConfig, elasticsearchUrlParamsSkipVerify } from "@/lib/connection/elasticsearchKibanaProxy";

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

    expect(saved).toEqual({ skipVerify: false, connectivityCheckDisabled: true });
    expect(elasticsearchConnectivityCheckDisabledFromConfig(saved)).toBe(true);
  });
});

describe("Elasticsearch skip-verify configuration", () => {
  it.each([true, "true", "TRUE", "1", "yes", "on"])("reads explicit enabled value %j", (value) => {
    expect(elasticsearchSkipVerifyFromConfig({ skipVerify: value })).toBe(true);
  });

  it.each([false, "false", "0", "no", "off"])("reads explicit disabled value %j", (value) => {
    expect(elasticsearchSkipVerifyFromConfig({ skipVerify: value })).toBe(false);
  });

  it.each(["", "maybe", 1, null, undefined])("treats unrecognized value %j as absent", (value) => {
    expect(elasticsearchSkipVerifyFromConfig({ skipVerify: value })).toBeUndefined();
  });

  it("parses URL params with last value winning", () => {
    expect(elasticsearchUrlParamsSkipVerify("sslmode=disable")).toBe(true);
    expect(elasticsearchUrlParamsSkipVerify("?tlsVerify=false")).toBe(true);
    expect(elasticsearchUrlParamsSkipVerify("insecure=true&insecure=false")).toBe(false);
    expect(elasticsearchUrlParamsSkipVerify("insecure=false&insecure=true")).toBe(true);
    expect(elasticsearchUrlParamsSkipVerify("verify=true&insecure=true")).toBe(true);
    expect(elasticsearchUrlParamsSkipVerify("sslmode=verify-full")).toBe(false);
    expect(elasticsearchUrlParamsSkipVerify("insecure=unexpected")).toBeUndefined();
    expect(elasticsearchUrlParamsSkipVerify("")).toBeUndefined();
  });

  it("resolves explicit toggle over URL params over legacy SSL checkbox", () => {
    const skip = { skipVerify: false };
    const keep = { skipVerify: true };
    expect(elasticsearchSkipVerifyEnabled({ ssl: true, external_config: skip })).toBe(false);
    expect(elasticsearchSkipVerifyEnabled({ ssl: true, url_params: "insecure=true", external_config: skip })).toBe(false);
    expect(elasticsearchSkipVerifyEnabled({ url_params: "sslmode=disable", external_config: skip })).toBe(false);
    expect(elasticsearchSkipVerifyEnabled({ external_config: keep })).toBe(true);
    expect(elasticsearchSkipVerifyEnabled({ url_params: "verify=true", external_config: keep })).toBe(true);
  });

  it("lets URL params override the legacy SSL checkbox and falls back to it when absent", () => {
    expect(elasticsearchSkipVerifyEnabled({ ssl: true, url_params: "verify=true" })).toBe(false);
    expect(elasticsearchSkipVerifyEnabled({ ssl: false, url_params: "insecure=true" })).toBe(true);
    expect(elasticsearchSkipVerifyEnabled({ ssl: true })).toBe(true);
    expect(elasticsearchSkipVerifyEnabled({ ssl: false })).toBe(false);
    expect(elasticsearchSkipVerifyEnabled({ ssl: true, external_config: { skipVerify: "maybe" } })).toBe(true);
  });

  it("always persists an explicit boolean so unchecking overrides the legacy SSL behavior", () => {
    const checked = buildElasticsearchExternalConfig("direct", "", "", "", false, "basic", true);
    const unchecked = buildElasticsearchExternalConfig("direct", "", "", "", false, "basic", false);
    const kibana = buildElasticsearchExternalConfig("kibana", "/kibana", "", "", false, "basic", false);

    expect(checked).toEqual({ skipVerify: true });
    expect(unchecked).toEqual({ skipVerify: false });
    expect(kibana).toEqual({ mode: "kibana", skipVerify: false, kibanaBasePath: "/kibana" });
    expect(elasticsearchSkipVerifyFromConfig(unchecked)).toBe(false);
    expect(elasticsearchSkipVerifyFromConfig(kibana)).toBe(false);
  });
});
