import aiApiKeyPolicyCases from "../../../../../../crates/dbx-ai-provider/tests/ai-api-key-policy-cases.json";
import { describe, expect, it } from "vitest";
import { AI_API_KEY_POLICY, aiConfigRequiresApiKey, evaluateAiApiKeyPolicy, extractAiEndpointHost } from "@/lib/ai/aiApiKeyPolicy";
import { getAiConfigRequiresApiKey } from "@/lib/ai/aiConfigCandidates";
import { AI_PROVIDER_PARTNER_PRESETS, AI_PROVIDER_PRESETS, AI_PROVIDER_VARIANT_PRESETS, getAiProviderPresetDefaultEndpoint } from "@/stores/settingsStore";
import type { AiProvider } from "@/types/ai";

describe("aiApiKeyPolicy", () => {
  it("matches every shared frontend/backend conformance case", () => {
    expect(aiApiKeyPolicyCases.length).toBeGreaterThan(0);

    for (const testCase of aiApiKeyPolicyCases) {
      expect(aiConfigRequiresApiKey(testCase.provider, testCase.endpoint), `provider=${testCase.provider} endpoint=${testCase.endpoint}`).toBe(testCase.requiresApiKey);
      expect(getAiConfigRequiresApiKey(testCase.provider as AiProvider, testCase.endpoint), `getAiConfigRequiresApiKey provider=${testCase.provider} endpoint=${testCase.endpoint}`).toBe(testCase.requiresApiKey);
    }
  });

  it("classifies every frontend provider preset, variant preset, and partner preset without drift", () => {
    const cliSet = new Set(AI_API_KEY_POLICY.cliProviders);
    const customSet = new Set(AI_API_KEY_POLICY.customEndpointProviders);
    const officialProviders = AI_API_KEY_POLICY.officialProviderHosts;
    const partnerHostSet = new Set(AI_API_KEY_POLICY.partnerPresetHosts.map((host) => host.toLowerCase()));

    for (const [provider, preset] of Object.entries(AI_PROVIDER_PRESETS)) {
      const memberships = Number(cliSet.has(provider)) + Number(customSet.has(provider)) + Number(provider in officialProviders);
      expect(memberships, `provider ${provider} must belong to exactly one policy category`).toBe(1);

      if (preset.requiresApiKey) {
        expect(provider in officialProviders, `cloud preset ${provider} must define officialProviderHosts`).toBe(true);
        for (const locale of ["zh-CN", "en"]) {
          const endpoint = getAiProviderPresetDefaultEndpoint(preset, locale);
          expect(aiConfigRequiresApiKey(provider, endpoint), `${provider} (${locale}) default endpoint must require API key`).toBe(true);
        }
        expect(aiConfigRequiresApiKey(provider, "http://127.0.0.1:8080/v1"), `${provider} custom endpoint must allow keyless access`).toBe(false);
      } else {
        expect(cliSet.has(provider) || customSet.has(provider), `keyless preset ${provider} must be cli or custom-endpoint`).toBe(true);
        expect(aiConfigRequiresApiKey(provider, preset.endpoint), `${provider} default endpoint must not require API key`).toBe(false);
      }
    }

    for (const variant of AI_PROVIDER_VARIANT_PRESETS) {
      for (const endpoint of [variant.endpoint, variant.internationalEndpoint]) {
        expect(aiConfigRequiresApiKey(variant.provider, endpoint), `variant ${variant.id} (${endpoint})`).toBe(variant.requiresApiKey);
      }
    }

    for (const partner of AI_PROVIDER_PARTNER_PRESETS) {
      const host = extractAiEndpointHost(partner.endpoint);
      expect(host, `partner ${partner.id} must have a valid HTTP(S) endpoint`).not.toBeNull();
      expect(partnerHostSet.has(host!), `partner ${partner.id} host ${host} must be in partnerPresetHosts`).toBe(true);
      expect(aiConfigRequiresApiKey(partner.provider, partner.endpoint), `partner ${partner.id} default endpoint`).toBe(true);
      expect(aiConfigRequiresApiKey(partner.provider, `${partner.endpoint.replace(/\/+$/, "")}/chat/completions`), `partner ${partner.id} explicit completions endpoint`).toBe(true);
    }
  });

  it("fails closed for unknown providers and empty official host lists", () => {
    const policy = {
      defaultUnknownProviderRequiresApiKey: true,
      cliProviders: ["codex-cli"],
      customEndpointProviders: ["openai-compatible"],
      officialProviderHosts: {
        "empty-hosts-cloud": [],
        "blank-hosts-cloud": ["   ", "..."],
      },
      partnerPresetHosts: ["apinebula.ai"],
    };

    expect(evaluateAiApiKeyPolicy(policy, "empty-hosts-cloud", "http://localhost:8080/v1")).toBe(true);
    expect(evaluateAiApiKeyPolicy(policy, "blank-hosts-cloud", "http://localhost:8080/v1")).toBe(true);
    expect(evaluateAiApiKeyPolicy(policy, "unknown-provider", "http://localhost:8080/v1")).toBe(true);
    expect(evaluateAiApiKeyPolicy(policy, undefined, "http://localhost:8080/v1")).toBe(true);
    expect(evaluateAiApiKeyPolicy(policy, null, "http://localhost:8080/v1")).toBe(true);
    expect(evaluateAiApiKeyPolicy(policy, "codex-cli", "https://apinebula.ai/v1")).toBe(false);
    expect(evaluateAiApiKeyPolicy(policy, "openai-compatible", "https://apinebula.ai/v1")).toBe(true);
    expect(evaluateAiApiKeyPolicy(policy, "openai-compatible", "http://localhost:8080/v1")).toBe(false);
  });
});
