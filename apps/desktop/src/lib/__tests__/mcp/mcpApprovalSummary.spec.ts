import { expect, it } from "vitest";
import { parseMcpApprovalSummary, resolveMcpApprovalAiConfig } from "@/lib/mcp/mcpApprovalSummary";
import { normalizeMcpApprovalAiSettings } from "@/lib/mcp/mcpApprovalAiSettings";
import type { AiConfigItem } from "@/types/ai";

it.each(["low", "medium", "high", "unknown"])("accepts the structured %s assessment", (riskLevel) => {
  const assessment = { riskLevel, summary: "执行操作。", risks: ["影响范围仍需核对。"] };
  expect(parseMcpApprovalSummary(JSON.stringify(assessment))).toEqual(assessment);
  expect(parseMcpApprovalSummary("```json\n" + JSON.stringify(assessment) + "\n```")).toEqual(assessment);
});

it.each([
  null,
  [],
  { riskLevel: "safe", summary: "执行", risks: ["无"] },
  { riskLevel: "low", summary: "", risks: ["原因"] },
  { riskLevel: "low", summary: "过长".repeat(200), risks: ["原因"] },
  { riskLevel: "low", summary: "执行", risks: [] },
  { riskLevel: "low", summary: "执行", risks: [null] },
  { riskLevel: "low", summary: "执行", risks: ["原因".repeat(150)] },
])("rejects malformed or verbose risk data instead of displaying a safe rating", (value) => {
  expect(() => parseMcpApprovalSummary(JSON.stringify(value))).toThrow();
});

it("defaults automatic disclosure to off and validates persisted selection types", () => {
  expect(normalizeMcpApprovalAiSettings()).toEqual({ configId: "", modelId: "", autoGenerate: false });
  expect(normalizeMcpApprovalAiSettings({ configId: " cfg ", modelId: " model ", autoGenerate: true })).toEqual({ configId: "cfg", modelId: "model", autoGenerate: true });
  expect(normalizeMcpApprovalAiSettings({ configId: 42, modelId: false, autoGenerate: "true" } as any)).toEqual({ configId: "", modelId: "", autoGenerate: false });
});

const savedConfig: AiConfigItem = {
  id: "cfg",
  name: "Test config",
  provider: "openai",
  endpoint: "https://example.invalid",
  apiKey: "test-key",
  model: "model",
  apiStyle: "completions",
  authMethod: "bearer",
};
const selection = { configId: "cfg", modelId: "model", autoGenerate: false };

it.each<Partial<AiConfigItem>>([{ endpoint: " " }, { apiKey: " " }, { provider: "minimax", apiStyle: "responses" }])("rejects incomplete or unsupported API configurations (%j)", (override) => {
  expect(resolveMcpApprovalAiConfig([{ ...savedConfig, ...override }], selection)).toBeNull();
});

it("accepts a local Ollama model without an API key", () => {
  const local = { ...savedConfig, provider: "ollama" as const, apiKey: "", endpoint: "http://localhost:11434" };
  expect(resolveMcpApprovalAiConfig([local], selection)).toMatchObject({ provider: "ollama", model: "model" });
});
