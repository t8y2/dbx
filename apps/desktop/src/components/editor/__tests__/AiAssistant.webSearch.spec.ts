// @vitest-environment happy-dom
//
// Focused mount coverage for the AI composer's per-message web search toggle.
// The general AiAssistant mount suite was dropped upstream in favor of smaller
// suites; these two cases pin the web search visibility and opt-in wiring.
import { createApp, h } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import AiAssistant from "@/components/editor/AiAssistant.vue";
import { endPanelResize } from "@/lib/app/panelResizeState";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import type { AiRequestInput } from "@/lib/ai/ai";

const aiAssistantWebSearchApi = vi.hoisted(() => ({
  runAgentStreamInputs: [] as unknown[],
  webSearchStatus: undefined as unknown,
  disabledWebSearchStatus: () => ({
    enabled: false,
    configured: false,
    usable: false,
    activeProvider: "tavily",
  }),
}));

vi.mock("@/lib/ai/ai", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runAgentStream: async (...args: unknown[]) => {
      aiAssistantWebSearchApi.runAgentStreamInputs.push(args[0]);
      return "";
    },
  };
});

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const empty = () => Promise.resolve([]);
  return {
    ...actual,
    loadAiConversations: () => Promise.resolve([]),
    loadAiRuns: () => Promise.resolve([]),
    aiCancelStream: () => Promise.resolve(true),
    loadWebSearchStatus: () => Promise.resolve(aiAssistantWebSearchApi.webSearchStatus ?? aiAssistantWebSearchApi.disabledWebSearchStatus()),
    updateAiConversationPluginConnections: () => Promise.resolve(),
    saveAiConversation: () => Promise.resolve(),
    saveAiConversationPin: () => Promise.resolve(true),
    saveAiRunState: () => Promise.resolve(),
    listUserSkills: () => Promise.resolve({ defaultRoot: { status: "ok", skills: [] }, customRoot: null }),
    readUserSkills: () => Promise.reject(new Error("readUserSkills not configured")),
    loadAiConfigs: empty,
    saveAiConfigItem: () => Promise.resolve(),
    listPlugins: () => Promise.resolve([]),
    getAiPluginToolPlugins: () => Promise.resolve([]),
    loadPromptTemplates: empty,
    getAiGlobalCustomInstructions: () => Promise.resolve(""),
    saveAiChatSelection: () => Promise.resolve(),
    loadAiChatSelection: () => Promise.resolve(null),
    listSchemas: empty,
    listDatabases: empty,
    checkConnectionHealth: () => Promise.resolve({ ok: true }),
    listTables: empty,
    getColumns: empty,
    listIndexes: empty,
    listForeignKeys: empty,
    loadDocsAnnotations: () => Promise.resolve(null),
  };
});

const cleanups: Array<() => void> = [];

afterEach(() => {
  endPanelResize();
  aiAssistantWebSearchApi.runAgentStreamInputs = [];
  aiAssistantWebSearchApi.webSearchStatus = undefined;
  while (cleanups.length) cleanups.pop()?.();
});

const POSTGRES: ConnectionConfig = {
  id: "postgres",
  name: "PostgreSQL",
  db_type: "postgres",
  host: "localhost",
  port: 5432,
  username: "",
  password: "",
  database: "app",
};

function configureDeepseekModel(settings: ReturnType<typeof useSettingsStore>): void {
  settings.aiConfigs = [
    {
      id: "deepseek-default",
      name: "DeepSeek",
      provider: "deepseek",
      apiKey: "test-key",
      authMethod: "api-key",
      endpoint: "https://api.deepseek.com",
      model: "deepseek-chat",
      apiStyle: "completions",
      isDefault: true,
    },
  ];
  settings.activeModel = { configId: "deepseek-default", modelId: "deepseek-chat" };
}

async function mountPanel(connection: ConnectionConfig, configureSettings: (settings: ReturnType<typeof useSettingsStore>) => void) {
  const pinia = createPinia();
  const errors: unknown[] = [];
  const app = createApp({ render: () => h(TooltipProvider, () => h(AiAssistant, { connection })) });
  app.use(pinia);
  app.use(i18n);
  app.config.errorHandler = (error) => errors.push(error);
  app.config.warnHandler = () => {};
  const settings = useSettingsStore(pinia);
  settings.isAiConfigLoaded = true;
  configureSettings(settings);
  useConnectionStore(pinia).connections = [connection];
  const container = document.createElement("div");
  document.body.append(container);
  app.mount(container);
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    app.unmount();
    container.remove();
  };
  cleanups.push(unmount);
  await settle();
  return { errors, container };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function sendControl(container: HTMLElement): HTMLButtonElement {
  return Array.from(container.querySelectorAll<HTMLButtonElement>(".ai-prompt-send-control")).find((button) => !button.classList.contains("ai-prompt-queue-control"))!;
}

async function sendPrompt(container: HTMLElement, text: string): Promise<void> {
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
  textarea.value = text;
  textarea.dispatchEvent(new Event("input"));
  await settle();
  sendControl(container).click();
  await settle();
}

describe("AiAssistant web search toggle", () => {
  it("hides the web search toggle when global web search is disabled", async () => {
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    expect(container.querySelector(".ai-web-search-toggle")).toBeNull();
  });

  it("passes the per-run web search opt-in only after the globe toggle is switched on", async () => {
    aiAssistantWebSearchApi.webSearchStatus = {
      enabled: true,
      configured: true,
      usable: true,
      activeProvider: "tavily",
    };
    const { container, errors } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "explain postgres indexes");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    await settle();
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    await sendPrompt(container, "postgres gin index documentation");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(1));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(true);
    // The toggle authorizes one message only and resets after send.
    await vi.waitFor(() => expect(toggle()!.getAttribute("aria-pressed")).toBe("false"));

    await sendPrompt(container, "postgres gist index documentation");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(2));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });
});
