// @vitest-environment happy-dom
//
// Focused mount coverage for the AI composer's per-message web search toggle.
// The general AiAssistant mount suite was dropped upstream in favor of smaller
// suites; these two cases pin the web search visibility and opt-in wiring.
// The last suite uses the same mount for the databases selected as context.
import { createApp, h } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import AiAssistant from "@/components/editor/AiAssistant.vue";
import { WEB_SEARCH_CONFIG_CHANGED_EVENT, WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY } from "@/lib/ai/webSearchConfig";
import { endPanelResize } from "@/lib/app/panelResizeState";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import type { AiRequestInput } from "@/lib/ai/ai";

const aiAssistantWebSearchApi = vi.hoisted(() => ({
  runAgentStreamInputs: [] as unknown[],
  webSearchStatus: undefined as unknown,
  webSearchStatusLoader: undefined as (() => Promise<unknown>) | undefined,
  disabledWebSearchStatus: () => ({
    enabled: false,
    configured: false,
    usable: false,
    activeProvider: "tavily",
    toggleMode: "per_message",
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
    loadWebSearchStatus: () => (aiAssistantWebSearchApi.webSearchStatusLoader ? aiAssistantWebSearchApi.webSearchStatusLoader() : Promise.resolve(aiAssistantWebSearchApi.webSearchStatus ?? aiAssistantWebSearchApi.disabledWebSearchStatus())),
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
    listSchemas: () => Promise.resolve(["public"]),
    loadSavedSqlLibrary: () => Promise.resolve({ folders: [], files: [] }),
    listDatabases: () => Promise.resolve([{ name: "app" }, { name: "sales" }]),
    connectDb: () => Promise.resolve("postgres"),
    checkConnectionHealth: () => Promise.resolve({ ok: true }),
    listTables: (_connectionId: string, database: string) => Promise.resolve(database === "sales" ? [{ name: "orders", table_type: "TABLE" }] : []),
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
  aiAssistantWebSearchApi.webSearchStatusLoader = undefined;
  while (cleanups.length) cleanups.pop()?.();
  localStorage.clear();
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
  return { errors, container, unmount };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function sendControl(container: HTMLElement): HTMLButtonElement {
  return Array.from(container.querySelectorAll<HTMLButtonElement>(".ai-prompt-send-control")).find((button) => !button.classList.contains("ai-prompt-queue-control"))!;
}

function usableStatus(toggleMode: "per_message" | "sticky") {
  return {
    enabled: true,
    configured: true,
    usable: true,
    activeProvider: "tavily",
    toggleMode,
  };
}

function deferredStatus() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
      toggleMode: "per_message",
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

  it("keeps the sticky web search toggle on across messages and remounts", async () => {
    aiAssistantWebSearchApi.webSearchStatus = {
      enabled: true,
      configured: true,
      usable: true,
      activeProvider: "tavily",
      toggleMode: "sticky",
    };
    const first = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => first.container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");

    await sendPrompt(first.container, "first sticky search");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(true);
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    await sendPrompt(first.container, "second sticky search");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(1));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(true);
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    // Remounting the panel simulates closing/reopening (or restarting) and
    // restores the sticky choice from local storage.
    first.unmount();
    const second = await mountPanel(POSTGRES, configureDeepseekModel);
    const secondToggle = () => second.container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(secondToggle()).not.toBeNull());
    expect(secondToggle()!.getAttribute("aria-pressed")).toBe("true");

    secondToggle()!.click();
    await settle();
    expect(secondToggle()!.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
    await sendPrompt(second.container, "third search after turning off");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(2));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);
  });

  it("clears the sticky web search toggle when web search becomes unavailable", async () => {
    aiAssistantWebSearchApi.webSearchStatus = {
      enabled: true,
      configured: true,
      usable: true,
      activeProvider: "tavily",
      toggleMode: "sticky",
    };
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");

    aiAssistantWebSearchApi.webSearchStatus = aiAssistantWebSearchApi.disabledWebSearchStatus();
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await vi.waitFor(() => expect(toggle()).toBeNull());
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();

    // Re-enabling web search later must not silently restore the old opt-in.
    aiAssistantWebSearchApi.webSearchStatus = {
      enabled: true,
      configured: true,
      usable: true,
      activeProvider: "tavily",
      toggleMode: "sticky",
    };
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
  });

  it("suspends sticky authorization immediately while a config refresh is pending", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("sticky");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    const pending = deferredStatus();
    aiAssistantWebSearchApi.webSearchStatusLoader = () => pending.promise;
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "send while refresh pending");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    pending.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
  });

  it("ignores stale status responses that resolve after a newer refresh", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("sticky");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");

    const older = deferredStatus();
    const newer = deferredStatus();
    let calls = 0;
    aiAssistantWebSearchApi.webSearchStatusLoader = () => (++calls === 1 ? older.promise : newer.promise);
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();

    newer.resolve(aiAssistantWebSearchApi.disabledWebSearchStatus());
    await settle();
    expect(toggle()).toBeNull();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();

    // The stale usable sticky response arriving late must not reopen the toggle.
    older.resolve(usableStatus("sticky"));
    await settle();
    expect(toggle()).toBeNull();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
  });

  it("clears sticky preference when the status refresh fails", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("sticky");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");

    aiAssistantWebSearchApi.webSearchStatusLoader = () => Promise.reject(new Error("status unavailable"));
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await vi.waitFor(() => expect(toggle()).toBeNull());
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
  });

  it("ignores a pending status refresh after the panel unmounts", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("sticky");
    const { container, errors, unmount } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();

    const pending = deferredStatus();
    aiAssistantWebSearchApi.webSearchStatusLoader = () => pending.promise;
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();
    unmount();
    pending.resolve(usableStatus("sticky"));
    await settle();
    expect(errors.map(String)).toEqual([]);
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");
  });

  it("preserves a pending per-message opt-in across an unchanged usable refresh", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("per_message");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    const pending = deferredStatus();
    aiAssistantWebSearchApi.webSearchStatusLoader = () => pending.promise;
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    pending.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");
  });

  it("does not restore a suspended per-message opt-in after a send during refresh", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("per_message");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    const pending = deferredStatus();
    aiAssistantWebSearchApi.webSearchStatusLoader = () => pending.promise;
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "message A during refresh");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    pending.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "message B after refresh");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(1));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);
  });

  it("guards the globe while reconciliation is pending and resumes after it resolves", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("sticky");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");

    // Settings cleared the sticky preference when switching to per_message.
    localStorage.removeItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY);
    const pending = deferredStatus();
    aiAssistantWebSearchApi.webSearchStatusLoader = () => pending.promise;
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();
    expect(toggle()!.disabled).toBe(true);
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();

    await sendPrompt(container, "send while refresh pending");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    pending.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.disabled).toBe(false);
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps reconciliation pending until the latest overlapping refresh resolves", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("sticky");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");

    const older = deferredStatus();
    const newer = deferredStatus();
    let calls = 0;
    aiAssistantWebSearchApi.webSearchStatusLoader = () => (++calls === 1 ? older.promise : newer.promise);
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    window.dispatchEvent(new Event(WEB_SEARCH_CONFIG_CHANGED_EVENT));
    await settle();

    older.resolve(usableStatus("sticky"));
    await settle();
    expect(toggle()!.disabled).toBe(true);
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    newer.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.disabled).toBe(false);
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
  });

  it("does not resurrect suspended per-message opt-in across overlapping disable and re-enable saves", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("per_message");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    const disabledRefresh = deferredStatus();
    const reenabledRefresh = deferredStatus();
    let calls = 0;
    aiAssistantWebSearchApi.webSearchStatusLoader = () => (++calls === 1 ? disabledRefresh.promise : reenabledRefresh.promise);
    window.dispatchEvent(new CustomEvent(WEB_SEARCH_CONFIG_CHANGED_EVENT, { detail: { usable: false, toggleMode: "per_message" } }));
    window.dispatchEvent(new CustomEvent(WEB_SEARCH_CONFIG_CHANGED_EVENT, { detail: { usable: true, toggleMode: "per_message" } }));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    reenabledRefresh.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "after disable and re-enable");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    disabledRefresh.resolve(aiAssistantWebSearchApi.disabledWebSearchStatus());
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
  });

  it("does not resurrect suspended per-message opt-in across per-message to sticky to per-message saves", async () => {
    aiAssistantWebSearchApi.webSearchStatus = usableStatus("per_message");
    const { container } = await mountPanel(POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    const stickyRefresh = deferredStatus();
    const perMessageRefresh = deferredStatus();
    let calls = 0;
    aiAssistantWebSearchApi.webSearchStatusLoader = () => (++calls === 1 ? stickyRefresh.promise : perMessageRefresh.promise);
    window.dispatchEvent(new CustomEvent(WEB_SEARCH_CONFIG_CHANGED_EVENT, { detail: { usable: true, toggleMode: "sticky" } }));
    window.dispatchEvent(new CustomEvent(WEB_SEARCH_CONFIG_CHANGED_EVENT, { detail: { usable: true, toggleMode: "per_message" } }));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    perMessageRefresh.resolve(usableStatus("per_message"));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "after mode round-trip");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    stickyRefresh.resolve(usableStatus("sticky"));
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("AiAssistant context databases", () => {
  it("keeps the extra databases and their tables when the first question gives the chat its id", async () => {
    const { container, errors } = await mountPanel(POSTGRES, configureDeepseekModel);
    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-database-selector-trigger")!;
    trigger().click();
    const option = (database: string) => document.querySelector<HTMLButtonElement>(`button[title="${database}"]`);
    await vi.waitFor(() => expect(option("sales")).not.toBeNull());
    option("app")!.parentElement!.querySelector<HTMLButtonElement>("[data-ai-database-target-action]")!.click();
    await vi.waitFor(() => expect(trigger().title).toBe("app"));
    option("sales")!.click();
    await vi.waitFor(() => expect(trigger().title).toBe("app, sales"));

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "@";
    textarea.dispatchEvent(new Event("input"));
    const orders = () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("orders"));
    await vi.waitFor(() => expect(orders()).toBeDefined());
    orders()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await settle();

    await sendPrompt(container, "first question");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs).toHaveLength(1));
    const first = aiAssistantWebSearchApi.runAgentStreamInputs[0] as AiRequestInput;
    expect(first.context.tables).toMatchObject([{ database: "sales", name: "orders" }]);
    expect(first.context.selectedDatabases).toEqual(["app", "sales"]);
    expect(trigger().title).toBe("app, sales");

    await settle();
    await sendPrompt(container, "second question");
    await vi.waitFor(() => expect(aiAssistantWebSearchApi.runAgentStreamInputs).toHaveLength(2));
    expect((aiAssistantWebSearchApi.runAgentStreamInputs[1] as AiRequestInput).context.selectedDatabases).toEqual(["app", "sales"]);
    expect(errors.map(String)).toEqual([]);
  });
});
