import { describe, expect, it } from "vitest";
import { elasticsearchSkipTlsVerifyFromUrlParams, setElasticsearchSkipTlsVerifyInUrlParams } from "@/lib/connection/elasticsearchTlsOptions";

describe("elasticsearchTlsOptions", () => {
  it("recognizes every backend-supported skip-verify url_params flag", () => {
    expect(elasticsearchSkipTlsVerifyFromUrlParams(undefined)).toBe(false);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("")).toBe(false);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("sslmode=require&verify=true")).toBe(false);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("insecure=true")).toBe(true);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("?tlsVerify=false")).toBe(true);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("verify=0")).toBe(true);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("accept_invalid_certs=on")).toBe(true);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("sslmode=disable")).toBe(true);
    expect(elasticsearchSkipTlsVerifyFromUrlParams("sslmode=allow")).toBe(true);
  });

  it("sets insecure=true while preserving unrelated params and clears conflicting flags", () => {
    const enabled = setElasticsearchSkipTlsVerifyInUrlParams("timeout=30&verify=true&sslmode=require", true);
    expect(enabled).toContain("timeout=30");
    expect(enabled).toContain("insecure=true");
    expect(enabled).not.toContain("verify=true");
    expect(enabled).not.toContain("sslmode=require");
    expect(elasticsearchSkipTlsVerifyFromUrlParams(enabled)).toBe(true);
  });

  it("clears all skip-verify flags when turned off while preserving unrelated params", () => {
    const cleared = setElasticsearchSkipTlsVerifyInUrlParams("timeout=30&insecure=true&tlsVerify=false&accept_invalid_certs=1&sslmode=disable", false);
    expect(cleared).toBe("timeout=30");
    expect(elasticsearchSkipTlsVerifyFromUrlParams(cleared)).toBe(false);
  });
});
