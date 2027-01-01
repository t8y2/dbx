import { describe, expect, it } from "vitest";
import type { AiConfig } from "@/types/ai";
import { getAiConfigRequiresApiKey, isAiConfigMissingRequiredApiKey, isAiConfigModelCandidate } from "@/lib/ai/aiConfigCandidates";

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: "openai",
    apiKey: "",
    authMethod: "bearer",
    endpoint: "http://localhost:8000/v1",
    model: "local-model",
    apiStyle: "completions",
    ...overrides,
  };
}

describe("aiConfigCandidates", () => {
  it("rejects a model candidate that is missing a required API key", () => {
    expect(isAiConfigMissingRequiredApiKey("", true)).toBe(true);
    expect(isAiConfigMissingRequiredApiKey("   ", true)).toBe(true);
    expect(isAiConfigMissingRequiredApiKey("sk-test", true)).toBe(false);
    expect(isAiConfigMissingRequiredApiKey("", false)).toBe(false);
    expect(isAiConfigModelCandidate(config(), true)).toBe(false);
    expect(isAiConfigModelCandidate(config({ apiKey: "sk-test" }), true)).toBe(true);
  });

  it("allows a blank API key when the provider does not require one", () => {
    expect(isAiConfigModelCandidate(config({ provider: "openai-compatible" }), false)).toBe(true);
  });

  it("resolves the required-key rule from provider and endpoint, matching the model selector", () => {
    expect(getAiConfigRequiresApiKey("openai-compatible", "https://apinebula.ai/v1")).toBe(true);
    expect(getAiConfigRequiresApiKey("openai-compatible", "http://localhost:8000/v1")).toBe(false);
    expect(getAiConfigRequiresApiKey("openai", "https://api.openai.com/v1/chat/completions")).toBe(true);
    expect(getAiConfigRequiresApiKey("openai", "http://localhost:8000/v1/chat/completions")).toBe(false);
    expect(getAiConfigRequiresApiKey("kimi", "https://api.kimi.com/coding/")).toBe(true);
  });
});
