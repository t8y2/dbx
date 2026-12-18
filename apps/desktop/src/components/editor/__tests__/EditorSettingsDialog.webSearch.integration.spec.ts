// @vitest-environment happy-dom

// Mounts the real Settings dialog on the AI tab and drives the Web Search
// section: loads the stored config, blocks an invalid endpoint, saves keyless
// and API-key modes, and notifies the chat panel through the config-changed
// event.

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { setLocale } from "@/i18n";
import EditorSettingsDialog from "@/components/editor/EditorSettingsDialog.vue";
import { WEB_SEARCH_CONFIG_CHANGED_EVENT, WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY } from "@/lib/ai/webSearchConfig";
import type { WebSearchConfig } from "@/types/ai";

const hoisted = vi.hoisted(() => ({
  config: null as WebSearchConfig | null,
  saves: [] as WebSearchConfig[],
  failLoad: false,
  failSave: false,
}));

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadEditorSettings: async () => null,
    saveEditorSettings: async () => undefined,
    loadHistoryRetentionLimit: async () => 5000,
    loadMcpHistoryRetentionLimit: async () => 5000,
    loadMcpGlobalPolicy: async () => null,
    loadDesktopSettings: async () => null,
    loadAiConfigs: async () => [],
    loadAiConfig: async () => null,
    loadAiProviderConfigs: async () => ({}),
    loadAiChatSelection: async () => null,
    loadPromptTemplates: async () => [],
    getAiGlobalCustomInstructions: async () => "",
    loadMaxAgentTurns: async () => 20,
    loadMaxRetries: async () => 3,
    webdavSyncSecretsStatus: async () => ({}),
    snippetSavedTokenStatus: async () => ({}),
    snippetSyncSettings: async () => ({}),
    loadWebSearchConfig: async () => {
      if (hoisted.failLoad) throw new Error("load failed");
      return cloneJson(hoisted.config);
    },
    saveWebSearchConfig: async (config: WebSearchConfig) => {
      if (hoisted.failSave) throw new Error("save failed");
      hoisted.saves.push(cloneJson(config));
      hoisted.config = cloneJson(config);
    },
  };
});

function baseConfig(overrides: Partial<WebSearchConfig["providers"]["tavily"]> = {}): WebSearchConfig {
  return {
    version: 1,
    enabled: false,
    activeProvider: "tavily",
    toggleMode: "per_message",
    providers: {
      tavily: {
        authMode: "keyless",
        endpoint: "https://api.tavily.com",
        apiKey: "",
        ...overrides,
      },
      exa_mcp: {
        authMode: "anonymous",
        endpoint: "https://mcp.exa.ai/mcp",
        apiKey: "",
      },
      deepseek: {
        endpoint: "https://api.deepseek.com",
        apiKey: "",
      },
      searxng: {
        endpoint: "",
      },
    },
    limits: {
      maxResults: 5,
      maxSearchCalls: 5,
      maxFetchCalls: 3,
      timeoutSeconds: 20,
      maxFetchChars: 12000,
      maxTotalResultChars: 40000,
    },
  };
}

let app: App | undefined;
let host: HTMLElement;
let configChangedEvents = 0;
const onConfigChanged = () => {
  configChangedEvents += 1;
};

async function settle() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

async function mountAiTab() {
  const pinia = createPinia();
  setActivePinia(pinia);
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(
    defineComponent({
      setup: () => () => h(EditorSettingsDialog, { variant: "page", open: true, initialTab: "ai", "onUpdate:open": () => {} }),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await settle();
}

function unmountAiTab() {
  app?.unmount();
  host?.remove();
  document.body.innerHTML = "";
  app = undefined;
}

function section(): HTMLElement {
  const element = host.querySelector<HTMLElement>('[data-settings-search-id="ai-web-search"]');
  expect(element, "Web Search section must render on the AI settings tab").not.toBeNull();
  return element!;
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text);
  expect(button, `button "${text}"`).toBeTruthy();
  return button!;
}

async function setInputValue(id: string, value: string, root: ParentNode = section()) {
  const input = root.querySelector<HTMLInputElement>(`#${id}`)!;
  expect(input, `#${id}`).not.toBeNull();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

async function chooseOption(triggerId: string, optionText: string) {
  const trigger = section().querySelector<HTMLElement>(`#${triggerId}`)!;
  expect(trigger, `#${triggerId}`).not.toBeNull();
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await settle();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === optionText);
  expect(option, `option "${optionText}"`).toBeTruthy();
  option!.focus();
  option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
}

beforeEach(async () => {
  await setLocale("en-US");
  hoisted.config = baseConfig();
  hoisted.saves = [];
  hoisted.failLoad = false;
  hoisted.failSave = false;
  configChangedEvents = 0;
  window.addEventListener(WEB_SEARCH_CONFIG_CHANGED_EVENT, onConfigChanged);
  localStorage.clear();
});

afterEach(() => {
  window.removeEventListener(WEB_SEARCH_CONFIG_CHANGED_EVENT, onConfigChanged);
  app?.unmount();
  host?.remove();
  document.body.innerHTML = "";
  app = undefined;
});

describe("Settings dialog Web Search section", { timeout: 30_000 }, () => {
  it("loads the stored config, rejects an invalid endpoint and saves the enabled keyless mode", async () => {
    hoisted.config = baseConfig({ endpoint: "https://search.example.internal" });
    await mountAiTab();

    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("https://search.example.internal");
    expect(section().querySelector("#ai-web-search-enabled")!.getAttribute("aria-checked")).toBe("false");

    // Invalid endpoint: the dialog never calls the backend.
    await setInputValue("ai-web-search-endpoint", "ftp://broken.example");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toEqual([]);
    expect(buttonByText(section(), "Save").disabled).toBe(false);

    // Enable the switch and save a valid endpoint.
    section().querySelector<HTMLButtonElement>("#ai-web-search-enabled")!.click();
    await settle();
    expect(section().querySelector("#ai-web-search-enabled")!.getAttribute("aria-checked")).toBe("true");
    await setInputValue("ai-web-search-endpoint", "https://search.example.internal/");
    buttonByText(section(), "Save").click();
    await settle();

    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0]).toMatchObject({
      enabled: true,
      activeProvider: "tavily",
      providers: { tavily: { authMode: "keyless", endpoint: "https://search.example.internal/", apiKey: "" } },
      limits: hoisted.config!.limits,
    });
    expect(configChangedEvents).toBe(1);
  });

  it("reveals the API key field only for api_key mode and sends an empty key after switching to keyless", async () => {
    await mountAiTab();
    expect(section().querySelector("#ai-web-search-api-key")).toBeNull();

    await chooseOption("ai-web-search-auth", "API key");
    const keyInput = section().querySelector<HTMLInputElement>("#ai-web-search-api-key");
    expect(keyInput, "api_key mode must reveal the API key field").not.toBeNull();
    expect(keyInput!.type).toBe("password");
    await setInputValue("ai-web-search-api-key", "  tvly-ui-key  ");
    buttonByText(section(), "Save").click();
    await settle();

    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0].providers.tavily.authMode).toBe("api_key");
    expect(hoisted.saves[0].providers.tavily.apiKey).toBe("tvly-ui-key");
    expect(configChangedEvents).toBe(1);

    // Switching back to keyless hides the field and never submits the old key.
    await chooseOption("ai-web-search-auth", "Keyless (free)");
    expect(section().querySelector("#ai-web-search-api-key")).toBeNull();
    buttonByText(section(), "Save").click();
    await settle();

    expect(hoisted.saves).toHaveLength(2);
    expect(hoisted.saves[1].providers.tavily.authMode).toBe("keyless");
    expect(hoisted.saves[1].providers.tavily.apiKey).toBe("");
    expect(configChangedEvents).toBe(2);

    // The successful keyless save cleared the key draft, so coming back to
    // API key mode starts empty instead of re-submitting the old secret.
    await chooseOption("ai-web-search-auth", "API key");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-api-key")!.value).toBe("");
  });

  it("switches providers, requires an Exa key in API-key mode, and preserves per-provider drafts", async () => {
    await mountAiTab();

    // Exa MCP starts anonymous: no API key field, existing Tavily draft kept.
    await chooseOption("ai-web-search-provider", "Exa MCP");
    expect(section().querySelector("#ai-web-search-auth")).not.toBeNull();
    expect(section().querySelector("#ai-web-search-api-key")).toBeNull();
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("https://mcp.exa.ai/mcp");
    expect(section().textContent).toContain("hosted MCP endpoint");

    await chooseOption("ai-web-search-auth", "API key");
    const exaKeyInput = section().querySelector<HTMLInputElement>("#ai-web-search-api-key");
    expect(exaKeyInput, "Exa API key mode must reveal the API key field").not.toBeNull();

    // Missing key blocks save.
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toEqual([]);

    await setInputValue("ai-web-search-endpoint", "https://mcp.exa.ai/custom");
    await setInputValue("ai-web-search-api-key", " exa-draft ");

    // DeepSeek always requires an API key and hides the auth select.
    await chooseOption("ai-web-search-provider", "DeepSeek");
    expect(section().querySelector("#ai-web-search-auth")).toBeNull();
    const deepSeekKey = section().querySelector<HTMLInputElement>("#ai-web-search-api-key");
    expect(deepSeekKey).not.toBeNull();
    expect(deepSeekKey!.value).toBe("");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("https://api.deepseek.com");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toEqual([]);
    await setInputValue("ai-web-search-api-key", " sk-draft ");

    // SearXNG has no auth or API key field and needs an explicit endpoint.
    await chooseOption("ai-web-search-provider", "SearXNG");
    expect(section().querySelector("#ai-web-search-auth")).toBeNull();
    expect(section().querySelector("#ai-web-search-api-key")).toBeNull();
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toEqual([]);
    await setInputValue("ai-web-search-endpoint", "http://localhost:8080/");
    section().querySelector<HTMLButtonElement>("#ai-web-search-enabled")!.click();
    await settle();
    buttonByText(section(), "Save").click();
    await settle();

    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0]).toMatchObject({
      enabled: true,
      activeProvider: "searxng",
      providers: {
        tavily: { authMode: "keyless", endpoint: "https://api.tavily.com", apiKey: "" },
        exa_mcp: { authMode: "api_key", endpoint: "https://mcp.exa.ai/custom", apiKey: "exa-draft" },
        deepseek: { endpoint: "https://api.deepseek.com", apiKey: "sk-draft" },
        searxng: { endpoint: "http://localhost:8080/" },
      },
    });
    expect(configChangedEvents).toBe(1);

    // Switching back restores the untouched per-provider drafts.
    await chooseOption("ai-web-search-provider", "Exa MCP");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("https://mcp.exa.ai/custom");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-api-key")!.value).toBe("exa-draft");
    await chooseOption("ai-web-search-provider", "DeepSeek");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-api-key")!.value).toBe("sk-draft");
  });

  it("loads every stored provider config and keeps secrets when saving another provider", async () => {
    const base = baseConfig();
    hoisted.config = {
      ...base,
      enabled: true,
      activeProvider: "deepseek",
      providers: {
        tavily: { authMode: "api_key", endpoint: "https://tavily.internal", apiKey: "tvly-stored" },
        exa_mcp: { authMode: "api_key", endpoint: "https://mcp.exa.ai/stored", apiKey: "exa-stored" },
        deepseek: { endpoint: "https://deepseek.internal", apiKey: "sk-stored" },
        searxng: { endpoint: "http://searx.internal:8080" },
      },
    };
    await mountAiTab();

    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("https://deepseek.internal");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-api-key")!.value).toBe("sk-stored");

    await chooseOption("ai-web-search-provider", "Exa MCP");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("https://mcp.exa.ai/stored");
    expect(section().querySelector<HTMLInputElement>("#ai-web-search-api-key")!.value).toBe("exa-stored");

    // Change the active provider back to DeepSeek and save; every stored key
    // (including inactive providers) is round-tripped.
    await chooseOption("ai-web-search-provider", "DeepSeek");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0]).toMatchObject({
      enabled: true,
      activeProvider: "deepseek",
      providers: {
        tavily: { authMode: "api_key", endpoint: "https://tavily.internal", apiKey: "tvly-stored" },
        exa_mcp: { authMode: "api_key", endpoint: "https://mcp.exa.ai/stored", apiKey: "exa-stored" },
        deepseek: { endpoint: "https://deepseek.internal", apiKey: "sk-stored" },
        searxng: { endpoint: "http://searx.internal:8080" },
      },
    });
  });

  async function attemptInactiveCredentialSave(providerLabel: string, endpoint: string, apiKey?: string) {
    await mountAiTab();
    await chooseOption("ai-web-search-provider", providerLabel);
    if (apiKey) await setInputValue("ai-web-search-api-key", apiKey);
    await setInputValue("ai-web-search-endpoint", endpoint);
    await chooseOption("ai-web-search-provider", "Tavily");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves, `${providerLabel} credential in inactive endpoint must not save`).toEqual([]);
  }

  // Each provider gets a fresh mount so a previously configured unsafe draft
  // cannot mask a missing check for the current provider.
  it("rejects an Exa credential in an inactive endpoint", async () => {
    await attemptInactiveCredentialSave("Exa MCP", "https://mcp.exa.ai/mcp?exaApiKey=example-secret");
  });

  it("rejects a form-encoded Bearer credential in an inactive endpoint", async () => {
    await attemptInactiveCredentialSave("Exa MCP", "https://mcp.exa.ai/mcp?q=Bearer+abcdefghijklmno");
  });

  it("rejects a DeepSeek access token in an inactive endpoint", async () => {
    await attemptInactiveCredentialSave("DeepSeek", "https://api.deepseek.com?access_token=deepseek-token", "sk-draft");
  });

  it("rejects userinfo in an inactive SearXNG endpoint", async () => {
    await attemptInactiveCredentialSave("SearXNG", "https://user:hunter2@searx.internal");
  });

  it("saves empty and non-sensitive inactive endpoints", async () => {
    await mountAiTab();
    await chooseOption("ai-web-search-provider", "Exa MCP");
    await setInputValue("ai-web-search-endpoint", "https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B");
    await chooseOption("ai-web-search-provider", "DeepSeek");
    await setInputValue("ai-web-search-api-key", "sk-draft");
    await chooseOption("ai-web-search-provider", "Tavily");
    buttonByText(section(), "Save").click();
    await settle();

    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0].providers).toMatchObject({
      exa_mcp: { endpoint: "https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B" },
      deepseek: { endpoint: "https://api.deepseek.com", apiKey: "sk-draft" },
      searxng: { endpoint: "" },
    });
  });

  it("loads and saves the composer web search toggle behavior", async () => {
    hoisted.config = { ...baseConfig(), toggleMode: "sticky" };
    await mountAiTab();

    expect(section().querySelector("#ai-web-search-toggle-mode")!.textContent).toContain("Stay on until turned off");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0].toggleMode).toBe("sticky");

    await chooseOption("ai-web-search-toggle-mode", "Current message only");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(2);
    expect(hoisted.saves[1].toggleMode).toBe("per_message");

    unmountAiTab();
    await mountAiTab();
    expect(section().querySelector("#ai-web-search-toggle-mode")!.textContent).toContain("Current message only");
  });

  it("clears the sticky preference when web search is disabled without the composer mounted", async () => {
    localStorage.setItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY, "true");
    hoisted.config = { ...baseConfig(), enabled: true, toggleMode: "sticky" };
    await mountAiTab();

    section().querySelector<HTMLButtonElement>("#ai-web-search-enabled")!.click();
    await settle();
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0].enabled).toBe(false);
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();

    // Re-enabling and saving again must not resurrect the revoked preference.
    section().querySelector<HTMLButtonElement>("#ai-web-search-enabled")!.click();
    await settle();
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(2);
    expect(hoisted.saves[1].enabled).toBe(true);
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
  });

  it("clears the sticky preference when switching modes away from sticky", async () => {
    localStorage.setItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY, "true");
    hoisted.config = { ...baseConfig(), enabled: true, toggleMode: "sticky" };
    await mountAiTab();

    await chooseOption("ai-web-search-toggle-mode", "Current message only");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(1);
    expect(hoisted.saves[0].toggleMode).toBe("per_message");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();

    // Switching back to sticky must not restore the invalidated preference.
    await chooseOption("ai-web-search-toggle-mode", "Stay on until turned off");
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toHaveLength(2);
    expect(hoisted.saves[1].toggleMode).toBe("sticky");
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBeNull();
  });

  it("keeps the sticky preference when a save fails", async () => {
    localStorage.setItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY, "true");
    hoisted.config = { ...baseConfig(), enabled: true, toggleMode: "sticky" };
    await mountAiTab();

    hoisted.failSave = true;
    section().querySelector<HTMLButtonElement>("#ai-web-search-enabled")!.click();
    await settle();
    buttonByText(section(), "Save").click();
    await settle();
    expect(hoisted.saves).toEqual([]);
    expect(localStorage.getItem(WEB_SEARCH_STICKY_ENABLED_STORAGE_KEY)).toBe("true");
  });

  it("persists an explicitly saved empty endpoint across reload instead of restoring the public default", async () => {
    const cases = [
      {
        providerKey: "deepseek" as const,
        providerLabel: "DeepSeek",
        otherLabel: "Tavily",
        apiKey: "sk-proxy",
        authMode: undefined,
      },
      {
        providerKey: "exa_mcp" as const,
        providerLabel: "Exa MCP",
        otherLabel: "Tavily",
        apiKey: "exa-proxy",
        authMode: "api_key" as const,
      },
      {
        providerKey: "tavily" as const,
        providerLabel: "Tavily",
        otherLabel: "Exa MCP",
        apiKey: "tvly-proxy",
        authMode: "api_key" as const,
      },
    ];
    for (const item of cases) {
      hoisted.config = baseConfig();
      hoisted.config.enabled = true;
      hoisted.config.activeProvider = item.providerKey;
      if (item.providerKey === "deepseek") {
        hoisted.config.providers.deepseek = { endpoint: "https://proxy.example", apiKey: item.apiKey };
      } else if (item.providerKey === "exa_mcp") {
        hoisted.config.providers.exa_mcp = { authMode: "api_key", endpoint: "https://proxy.example/mcp", apiKey: item.apiKey };
      } else {
        hoisted.config.providers.tavily = { authMode: "api_key", endpoint: "https://proxy.example", apiKey: item.apiKey };
      }
      hoisted.saves = [];

      await mountAiTab();
      await setInputValue("ai-web-search-endpoint", "");
      await chooseOption("ai-web-search-provider", item.otherLabel);
      buttonByText(section(), "Save").click();
      await settle();
      expect(hoisted.saves, `${item.providerKey} inactive empty endpoint should save`).toHaveLength(1);
      expect(hoisted.saves[0].providers[item.providerKey]).toMatchObject({ endpoint: "", apiKey: item.apiKey });

      // Reopen settings from the persisted config: the empty endpoint must
      // stay empty instead of falling back to the public default.
      unmountAiTab();
      hoisted.saves = [];
      await mountAiTab();
      await chooseOption("ai-web-search-provider", item.providerLabel);
      expect(section().querySelector<HTMLInputElement>("#ai-web-search-endpoint")!.value).toBe("");
      expect(section().querySelector<HTMLInputElement>("#ai-web-search-api-key")!.value).toBe(item.apiKey);
      buttonByText(section(), "Save").click();
      await settle();
      expect(hoisted.saves, `${item.providerKey} with empty endpoint must not save`).toEqual([]);
      unmountAiTab();
    }
  });
});
