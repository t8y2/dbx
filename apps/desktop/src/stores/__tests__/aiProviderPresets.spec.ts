import { describe, expect, it } from "vitest";
import type { AiProvider } from "@/types/ai";
import { AI_PROVIDER_PARTNER_PRESETS, AI_PROVIDER_PRESETS, AI_PROVIDER_VARIANT_PRESETS, normalizeAiConfig } from "@/stores/settingsStore";

// Exact expected model IDs for every entry in AI_PROVIDER_PRESETS so adding or
// editing any built-in preset without updating this table fails loudly.
const EXPECTED_PRESET_MODELS: Record<AiProvider, string> = {
  claude: "claude-sonnet-5-5",
  openai: "gpt-6-luna",
  gemini: "gemini-3.8-flash",
  deepseek: "deepseek-v4-flash",
  kimi: "",
  qwen: "qwen-plus",
  zhipu: "glm-5.3",
  minimax: "MiniMax-M3.1-Flash",
  ollama: "llama3.1",
  "anthropic-compatible": "",
  "openai-compatible": "",
  "claude-code-cli": "default",
  "codex-cli": "default",
  "opencode-cli": "default",
  "cursor-cli": "default",
  "codebuddy-cli": "default",
  "qoder-cli": "default",
  "grok-cli": "default",
  "pi-agent-cli": "default",
  custom: "",
};

// Shut down on the first-party provider APIs according to official lifecycle pages.
const SHUT_DOWN_MODEL_IDS = new Set(["claude-sonnet-4-20250514", "claude-sonnet-4-5-20250929", "claude-opus-4-20250514", "gemini-1.5-pro", "gemini-1.5-flash", "gemini-1.5-flash-8b"]);

describe("AI provider preset defaults", () => {
  it("covers every built-in preset and pins its exact model id", () => {
    expect(Object.keys(AI_PROVIDER_PRESETS).sort()).toEqual(Object.keys(EXPECTED_PRESET_MODELS).sort());
    for (const [provider, model] of Object.entries(EXPECTED_PRESET_MODELS) as [AiProvider, string][]) {
      expect(AI_PROVIDER_PRESETS[provider].model, provider).toBe(model);
      expect(AI_PROVIDER_PRESETS[provider].provider, provider).toBe(provider);
    }
  });

  it("uses non-retired request settings for Claude, OpenAI, and Gemini", () => {
    expect(AI_PROVIDER_PRESETS.claude).toMatchObject({
      provider: "claude",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "claude-sonnet-5-5",
      apiStyle: "completions",
      authMethod: "api-key",
    });
    expect(AI_PROVIDER_PRESETS.openai).toMatchObject({
      provider: "openai",
      endpoint: "https://api.openai.com/v1/chat/completions",
      model: "gpt-6-luna",
      apiStyle: "completions",
      authMethod: "bearer",
    });
    expect(AI_PROVIDER_PRESETS.gemini).toMatchObject({
      provider: "gemini",
      endpoint: "https://generativelanguage.googleapis.com",
      model: "gemini-3.8-flash",
      apiStyle: "completions",
      authMethod: "api-key",
    });

    for (const provider of ["claude", "openai", "gemini"] as const) {
      const preset = AI_PROVIDER_PRESETS[provider];
      const config = normalizeAiConfig({ provider });
      expect(config.model).toBe(preset.model);
      expect(config.endpoint).toBe(preset.endpoint);
      expect(config.apiStyle).toBe(preset.apiStyle);
      expect(config.authMethod).toBe(preset.authMethod);
      // Explicit user model overrides must never be rewritten by normalization.
      expect(normalizeAiConfig({ provider, model: "user-chosen-model" }).model).toBe("user-chosen-model");
    }
  });

  it("does not ship shut-down model ids in any built-in, variant, or partner preset", () => {
    const presets = [...Object.values(AI_PROVIDER_PRESETS), ...AI_PROVIDER_VARIANT_PRESETS, ...AI_PROVIDER_PARTNER_PRESETS];
    for (const preset of presets) {
      expect(SHUT_DOWN_MODEL_IDS.has(preset.model), `${preset.label}:${preset.model}`).toBe(false);
      for (const model of preset.models ?? []) {
        expect(SHUT_DOWN_MODEL_IDS.has(model.name), `${preset.label}:${model.name}`).toBe(false);
      }
    }
    // gpt-4o-mini is still live until 2027-01-14, but is deprecated; the default must already be migrated.
    expect(AI_PROVIDER_PRESETS.openai.model).not.toBe("gpt-4o-mini");
    expect(AI_PROVIDER_PRESETS.openai.model.startsWith("gpt-6")).toBe(true);
    expect(AI_PROVIDER_PRESETS.gemini.model).not.toMatch(/^gemini-1\.5/);
    expect(AI_PROVIDER_PRESETS.claude.model).not.toMatch(/^claude-sonnet-4-20250514$/);
  });
});
