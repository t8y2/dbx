import { strict as assert } from "node:assert";
import { test } from "vitest";
import { PluginHostBridge, type PluginHostBridgeApi } from "../../apps/desktop/src/lib/plugins/pluginHostBridge.ts";
import type { PluginAiGenerateRequest, PluginAiStreamRequest } from "../../apps/desktop/src/lib/plugins/pluginAiCompletion.ts";
import type { AiEffortCapability } from "../../apps/desktop/src/types/ai.ts";
import type { InstalledPlugin, PluginWorkbenchContribution } from "../../apps/desktop/src/types/database.ts";

function plugin(permissions: string[]): InstalledPlugin {
  return {
    manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions, drivers: [], contributions: [] },
    compatibility: { compatible: true },
  } as InstalledPlugin;
}

const workbench = { type: "workbench", id: "sample.main", label: "Sample" } as PluginWorkbenchContribution;

function sandbox() {
  const messages: Record<string, unknown>[] = [];
  const target = { postMessage: (message: unknown) => messages.push(message as Record<string, unknown>) } as unknown as Window;
  return { messages, target };
}

function send(bridge: PluginHostBridge, target: Window, method: string, params: unknown, id = "1"): void {
  bridge.handleWindowMessage({
    source: target,
    data: { source: "dbx-plugin", version: 1, type: "request", id, method, params },
  } as MessageEvent);
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Sends one bridge request and resolves with its response message. */
async function request(bridge: PluginHostBridge, target: Window, messages: Record<string, unknown>[], method: string, params: unknown): Promise<Record<string, unknown>> {
  const id = `r${messages.length}`;
  send(bridge, target, method, params, id);
  await until(() => messages.some((message) => message.id === id), `${method} response`);
  return messages.find((message) => message.id === id)!;
}

const capability: AiEffortCapability = {
  kind: "enum",
  options: [{ id: "high", label: "High", selection: { kind: "enum", value: "high" } }],
  default: { kind: "enum", value: "high" },
  source: "officialRegistry",
};

function bridgeApi(overrides: Partial<PluginHostBridgeApi> = {}) {
  const generated: PluginAiGenerateRequest[] = [];
  const streamed: PluginAiStreamRequest[] = [];
  const capabilityCalls: { configId: string; model: string }[] = [];
  const api: PluginHostBridgeApi = {
    invoke: async () => undefined,
    notify: async () => undefined,
    sendBinary: async () => undefined,
    readAsset: async () => ({ dataBase64: "", contentType: "" }),
    listAiModels: async () => [],
    generateAiText: async (_pluginName, input) => {
      generated.push(input);
      return "ok";
    },
    generateAiTextStream: async (_pluginName, input) => {
      streamed.push(input);
      return "ok";
    },
    cancelAiGeneration: async () => true,
    getAiEffortCapability: async (configId, model) => {
      capabilityCalls.push({ configId, model });
      return capability;
    },
    ...overrides,
  };
  return { api, generated, streamed, capabilityCalls };
}

test("generateText and generateTextStream forward a validated reasoningEffort", async () => {
  const { messages, target } = sandbox();
  const { api, generated, streamed } = bridgeApi();
  const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, api);
  bridge.sendInit();
  assert.equal((messages[0].capabilities as { aiReasoningEffort: boolean }).aiReasoningEffort, true);

  const plain = await request(bridge, target, messages, "host.ai.generateText", { configId: "one", model: "gpt-5", prompt: "hi", reasoningEffort: { kind: "enum", value: " high " } });
  assert.equal(plain.error, undefined);
  assert.deepEqual(generated[0], { configId: "one", model: "gpt-5", prompt: "hi", reasoningEffort: { kind: "enum", value: "high" } });

  const stream = await request(bridge, target, messages, "host.ai.generateTextStream", { configId: "one", model: "gpt-5", prompt: "hi", requestId: "gen-1", reasoningEffort: { kind: "integer", value: 1024 } });
  assert.equal(stream.error, undefined);
  assert.deepEqual(streamed[0], { configId: "one", model: "gpt-5", prompt: "hi", requestId: "gen-1", reasoningEffort: { kind: "integer", value: 1024 } });

  // Absent or null effort keeps the previous payload shape unchanged.
  await request(bridge, target, messages, "host.ai.generateText", { configId: "one", model: "gpt-5", prompt: "hi", reasoningEffort: null });
  assert.deepEqual(generated[1], { configId: "one", model: "gpt-5", prompt: "hi" });
});

test("malformed reasoningEffort selections are rejected before reaching the host", async () => {
  const { messages, target } = sandbox();
  const { api, generated } = bridgeApi();
  const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, api);
  const invalid: unknown[] = [
    "high",
    { kind: "enum" },
    { kind: "enum", value: " " },
    { kind: "enum", value: "bad\nvalue" },
    { kind: "enum", value: "x".repeat(65) },
    { kind: "enum", value: "high", extra: true },
    { kind: "providerDefault", value: null },
    { kind: "integer", value: 1.5 },
    { kind: "integer", value: "1024" },
    { kind: "boolean", value: "yes" },
    { kind: "warp", value: "high" },
  ];
  for (const reasoningEffort of invalid) {
    const response = await request(bridge, target, messages, "host.ai.generateText", { configId: "one", model: "gpt-5", prompt: "hi", reasoningEffort });
    assert.match(String(response.error), /AI reasoningEffort/, JSON.stringify(reasoningEffort));
  }
  assert.equal(generated.length, 0);

  const valid: unknown[] = [{ kind: "providerDefault" }, { kind: "disabled" }, { kind: "boolean", value: false }, { kind: "text", value: "custom" }, { kind: "integer", value: -1 }];
  for (const reasoningEffort of valid) {
    const response = await request(bridge, target, messages, "host.ai.generateText", { configId: "one", model: "gpt-5", prompt: "hi", reasoningEffort });
    assert.equal(response.error, undefined, JSON.stringify(reasoningEffort));
  }
  assert.equal(generated.length, valid.length);
});

test("host.ai.getEffortCapability requires host.ai and returns the resolved capability", async () => {
  const { messages, target } = sandbox();
  const { api, capabilityCalls } = bridgeApi();
  const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, api);
  const response = await request(bridge, target, messages, "host.ai.getEffortCapability", { configId: "one", model: "gpt-5" });
  assert.deepEqual(response.result, capability);
  assert.deepEqual(capabilityCalls, [{ configId: "one", model: "gpt-5" }]);

  for (const params of [{ configId: "one" }, { configId: "one", model: " " }, { configId: "x".repeat(257), model: "gpt-5" }, { configId: 1, model: "gpt-5" }]) {
    const invalid = await request(bridge, target, messages, "host.ai.getEffortCapability", params);
    assert.match(String(invalid.error), /Invalid AI (configId|model)/);
  }

  // Without a host capability resolver the flag stays off and the call is refused.
  const { messages: bareMessages, target: bareTarget } = sandbox();
  const bare = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => bareTarget, bridgeApi({ getAiEffortCapability: undefined }).api);
  bare.sendInit();
  assert.equal((bareMessages[0].capabilities as { aiReasoningEffort: boolean }).aiReasoningEffort, false);
  const refused = await request(bare, bareTarget, bareMessages, "host.ai.getEffortCapability", { configId: "one", model: "gpt-5" });
  assert.match(String(refused.error), /unavailable/);

  // Declaring no host.ai permission rejects both generation and capability discovery.
  const { messages: deniedMessages, target: deniedTarget } = sandbox();
  const denied = new PluginHostBridge(plugin([]), workbench, {}, () => deniedTarget, bridgeApi().api);
  for (const method of ["host.ai.getEffortCapability", "host.ai.generateText"]) {
    const params = method === "host.ai.getEffortCapability" ? { configId: "one", model: "gpt-5" } : { configId: "one", model: "gpt-5", prompt: "hi", reasoningEffort: { kind: "enum", value: "high" } };
    const deniedResponse = await request(denied, deniedTarget, deniedMessages, method, params);
    assert.match(String(deniedResponse.error), /host\.ai/);
  }
});

test("a cancelled generation keeps its request id reserved until settlement", async () => {
  const { messages, target } = sandbox();
  let finish: (() => void) | undefined;
  let emit: ((chunk: { delta: string; done: boolean }) => void) | undefined;
  const { api } = bridgeApi({
    generateAiTextStream: async (_name, _input, onChunk) => {
      emit = onChunk;
      return new Promise<string>((resolve) => {
        finish = () => resolve("ok");
      });
    },
  });
  const bridge = new PluginHostBridge(plugin(["host.ai"]), workbench, {}, () => target, api);
  const generation = { configId: "one", model: "model", prompt: "hi", requestId: "same-id" };
  send(bridge, target, "host.ai.generateTextStream", generation, "old");
  await until(() => !!finish, "old request");
  const cancel = await request(bridge, target, messages, "host.ai.cancelGeneration", { requestId: generation.requestId });
  assert.deepEqual(cancel.result, { cancelled: true });
  emit?.({ delta: "late", done: false });
  const duplicate = await request(bridge, target, messages, "host.ai.generateTextStream", generation);
  assert.match(String(duplicate.error), /Duplicate AI requestId/);
  finish?.();
  await until(() => messages.some((message) => message.id === "old"), "old settlement");
  assert.equal(
    messages.some((message) => message.method === "host.ai.generationChunk"),
    false,
  );

  finish = undefined;
  send(bridge, target, "host.ai.generateTextStream", generation, "new");
  await until(() => !!finish, "reused id");
  emit?.({ delta: "valid", done: false });
  assert.equal(
    messages.some((message) => message.method === "host.ai.generationChunk"),
    true,
  );
  const finishNew = finish as (() => void) | undefined;
  finishNew?.();
  await until(() => messages.some((message) => message.id === "new"), "new settlement");
});
