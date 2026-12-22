import { describe, expect, it } from "vitest";
import { AI_PROVIDER_PRESETS } from "@/stores/settingsStore";

describe("AI provider preset defaults", () => {
  it("does not ship retired or deprecated default model ids", () => {
    expect(AI_PROVIDER_PRESETS.claude.model).toBe("claude-sonnet-5-5");
    expect(AI_PROVIDER_PRESETS.openai.model).toBe("gpt-6-luna");
  });
});
