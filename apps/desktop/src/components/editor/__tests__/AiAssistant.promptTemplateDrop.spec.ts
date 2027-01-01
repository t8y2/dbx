// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import AiAssistant from "@/components/editor/AiAssistant.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { usePromptTemplateStore } from "@/stores/promptTemplateStore";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const empty = async () => [];
  return {
    ...actual,
    loadAiConversations: empty,
    loadAiRuns: empty,
    loadAiConfigs: empty,
    listPlugins: empty,
    listSchemas: empty,
    listDatabases: empty,
    listTables: empty,
    checkConnectionHealth: async () => ({ ok: true }),
    getAiPluginToolPlugins: empty,
    listUserSkills: async () => ({ defaultRoot: { status: "ok", skills: [] }, customRoot: null }),
    loadWebSearchStatus: async () => ({ enabled: false, configured: false, usable: false }),
    saveAiChatSelection: async () => {},
    loadAiChatSelection: async () => null,
  };
});

function drag(element: Element, type: string, dataTransfer: DataTransfer) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  element.dispatchEvent(event);
  return event;
}

it("copies a template into the prompt at the selection without changing the saved template or doubling selected instructions", async () => {
  const connection = { id: "demo", name: "Demo", db_type: "postgres" as const, host: "localhost", port: 5432, username: "", password: "", database: "demo" };
  const app = createApp(() => h(TooltipProvider, null, () => h(AiAssistant, { connection })));
  const pinia = createPinia();
  app.use(pinia);
  app.use(i18n);
  const settings = useSettingsStore(pinia);
  useConnectionStore(pinia).connections = [connection];
  settings.isAiConfigLoaded = false;
  settings.aiDefaultTemplatesByDbType = { postgres: ["A", "B"] };
  const store = usePromptTemplateStore(pinia);
  store.isLoaded = true;
  store.templates = ["A", "B"].map((id) => ({ id, name: "Template " + id, content: id === "A" ? "First\r\nSecond" : "Other", createdAt: "", updatedAt: "" }));
  const host = document.body.appendChild(document.createElement("div"));
  app.mount(host);
  try {
    const input = host.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    const trigger = host.querySelector<HTMLButtonElement>(".ai-template-selector-trigger")!;
    const entries = () => document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[draggable="true"]');
    const open = async () => {
      trigger.click();
      await vi.waitFor(() => expect(entries()).toHaveLength(2));
    };
    input.value = "before xxx after";
    input.dispatchEvent(new Event("input"));
    input.setSelectionRange(7, 10);
    await open();
    entries()[0]!.click();
    entries()[1]!.click();
    await nextTick();
    expect(entries()[0]!.getAttribute("aria-pressed")).toBe("true");
    input.dispatchEvent(new Event("compositionstart"));
    expect(drag(entries()[0]!, "dragstart", new DataTransfer()).defaultPrevented).toBe(true);
    document.querySelector<HTMLButtonElement>("[data-ai-insert-template]")!.click();
    expect(input.value).toBe("before xxx after");
    input.dispatchEvent(new Event("compositionend"));
    const transfer = new DataTransfer();
    drag(entries()[0]!, "dragstart", transfer);
    await nextTick();
    expect(entries()[0]!.closest(".pointer-events-none")).toBeNull();
    expect(transfer.getData("text/plain")).toBe("");
    expect(drag(input, "dragover", transfer).defaultPrevented).toBe(true);
    expect(drag(input, "drop", transfer).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(entries()).toHaveLength(0));
    expect(input.value).toBe("before First\nSecond after");
    expect(input.selectionStart).toBe(19);
    expect(input.selectionEnd).toBe(19);
    expect(document.activeElement).toBe(input);
    expect(store.templates[0]!.content).toBe("First\r\nSecond");
    // Late loading must not reactivate the original instruction after insertion.
    settings.isAiConfigLoaded = true;
    await nextTick();
    await open();
    expect(entries()[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(entries()[1]!.getAttribute("aria-pressed")).toBe("true");
    // A canceled drag or external text drop must not activate our template handler.
    expect(drag(input, "drop", transfer).defaultPrevented).toBe(false);
    drag(entries()[1]!, "dragstart", transfer);
    drag(entries()[1]!, "dragend", transfer);
    expect(drag(input, "drop", transfer).defaultPrevented).toBe(false);
    const mismatch = new DataTransfer();
    drag(entries()[0]!, "dragstart", mismatch);
    mismatch.setData(mismatch.types[0]!, "B");
    drag(input, "drop", mismatch);
    expect(input.value).toBe("before First\nSecond after");
    const text = new DataTransfer();
    text.setData("text/plain", "plain");
    expect(drag(input, "drop", text).defaultPrevented).toBe(false);
    expect(input.value).toBe("before First\nSecond after");
    // The accessible insert control uses the same path in webviews without drag events.
    document.querySelectorAll<HTMLButtonElement>("[data-ai-insert-template]")[1]!.click();
    await nextTick();
    expect(input.value).toBe("before First\nSecondOther after");
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
  }
});
