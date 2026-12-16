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
import { WEB_SEARCH_CONFIG_CHANGED_EVENT } from "@/lib/ai/webSearchConfig";
import type { WebSearchConfig } from "@/types/ai";

const hoisted = vi.hoisted(() => ({
  config: null as WebSearchConfig | null,
  saves: [] as WebSearchConfig[],
  failLoad: false,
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
      hoisted.saves.push(cloneJson(config));
    },
  };
});

function baseConfig(overrides: Partial<WebSearchConfig["providers"]["tavily"]> = {}): WebSearchConfig {
  return {
    version: 1,
    enabled: false,
    activeProvider: "tavily",
    providers: {
      tavily: {
        authMode: "keyless",
        endpoint: "https://api.tavily.com",
        apiKey: "",
        ...overrides,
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
});
