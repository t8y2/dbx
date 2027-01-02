// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import zh from "@/i18n/locales/zh-CN";
import type { AiConfig } from "@/types/ai";
import type { AiCompletionRequest, AiStreamChunk } from "@/lib/backend/api";
import AiStandaloneAsk from "../AiStandaloneAsk.vue";

// Only the two text stream functions exist here. In particular there is no
// connection, schema loader, agent runner or SQL execution API.
const api = vi.hoisted(() => ({ aiStream: vi.fn(), aiCancelStream: vi.fn(async () => true) }));
vi.mock("@/lib/backend/api", () => api);
let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.clearAllMocks();
});

async function mount(provider: AiConfig["provider"] = "ollama", options: Partial<AiConfig> = {}) {
  const config = { provider, model: "mock-model", authMethod: "api-key", apiStyle: "completions", apiKey: "", endpoint: "", ...options } satisfies AiConfig;
  const app = createApp(() => h(AiStandaloneAsk, { config }));
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage } }));
  const host = document.body.appendChild(document.createElement("div"));
  cleanup = () => {
    app.unmount();
    host.remove();
    cleanup = undefined;
  };
  app.mount(host);
  await nextTick();
  const input = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  const ask = async (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await nextTick();
  };
  return { input, ask };
}

it("sends only this temporary transcript, shows plain text, and forgets it on close", async () => {
  api.aiStream.mockImplementation(async (session_id: string, _request: AiCompletionRequest, receive: (c: AiStreamChunk) => void) => {
    receive({ session_id: "other", delta: "discard", done: false });
    receive({ session_id, delta: "<b>SELECT 1</b>", done: true });
  });
  const { ask } = await mount();
  await ask("example?");
  expect(api.aiStream.mock.calls[0]![1]).toMatchObject({ messages: [{ role: "user", content: "example?" }], taskContract: { action: "general", mode: "ask", userRequest: "example?" } });
  expect(api.aiStream.mock.calls[0]![1]).not.toHaveProperty("context");
  expect(document.querySelector('[role="log"]')?.textContent).toContain("<b>SELECT 1</b>");
  expect(document.querySelector('[role="log"] b')).toBeNull();
  await ask("why?");
  expect(api.aiStream.mock.calls[1]![1].messages.map((m: { content: string }) => m.content)).toEqual(["example?", "<b>SELECT 1</b>", "why?"]);
  cleanup?.();
  await (await mount()).ask("again");
  expect(api.aiStream.mock.calls[2]![1].messages).toEqual([{ role: "user", content: "again" }]);
});

it("rejects CLI models even when submitted from the keyboard", async () => {
  const { input, ask } = await mount("codex-cli");
  expect(input.disabled).toBe(true);
  await ask("select");
  expect(api.aiStream).not.toHaveBeenCalled();
});

it("cancels the owned stream when closed and ignores a late answer", async () => {
  let finish!: () => void;
  api.aiStream.mockImplementationOnce(
    (session_id: string, _request: AiCompletionRequest, receive: (c: AiStreamChunk) => void) =>
      new Promise<void>((resolve) => {
        finish = () => {
          receive({ session_id, delta: "late", done: true });
          resolve();
        };
      }),
  );
  const { ask } = await mount();
  await ask("hello");
  const id = api.aiStream.mock.calls[0]![0];
  cleanup?.();
  expect(api.aiCancelStream).toHaveBeenCalledWith(id);
  await mount();
  finish();
  await nextTick();
  expect(document.querySelector('[role="log"]')?.textContent).not.toContain("late");
});

it("keeps the question available when a stream ends without a receipt", async () => {
  api.aiStream.mockResolvedValueOnce(undefined);
  const { input, ask } = await mount();
  await ask("try again?");
  expect(input.value).toBe("try again?");
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
});

it.each([
  [true, undefined, 8192],
  [true, 128, 8192],
  [true, 12000, 12000],
  [false, 512, 512],
  [false, undefined, 2400],
] as const)("uses the general action output budget for thinking=%s and limit=%s", async (enableThinking, maxOutputTokens, expected) => {
  const { ask } = await mount("ollama", { enableThinking, maxOutputTokens });
  await ask("help");
  expect(api.aiStream.mock.calls[0]![1].maxTokens).toBe(expected);
});
