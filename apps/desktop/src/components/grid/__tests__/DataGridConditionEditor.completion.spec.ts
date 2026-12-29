// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/stores/settingsStore";
import DataGridConditionEditor from "../DataGridConditionEditor.vue";

function mountEditor(initialValue = "") {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  const value = ref(initialValue);
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(DataGridConditionEditor, {
      kind: "where",
      columns: ["status", "created_at", "user_id"],
      historyScope: { connectionId: "conn-1", database: "app", table: "orders" },
      modelValue: value.value,
      "onUpdate:modelValue": (next: string) => {
        value.value = next;
      },
    }),
  );
  app.use(pinia);
  app.mount(host);
  const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
  return {
    settings,
    value,
    input,
    suggestionItems: () => Array.from(document.body.querySelectorAll<HTMLElement>("[role='option']")).map((node) => node.textContent?.trim() ?? ""),
    unmount: () => {
      app.unmount();
      host.remove();
    },
  };
}

async function setInputValue(input: HTMLTextAreaElement, next: string) {
  input.value = next;
  input.selectionStart = next.length;
  input.selectionEnd = next.length;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}

describe("DataGridConditionEditor completion settings (#16764)", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("honors completionAutoActivationDelayMs and require-prefix vs positional trigger modes", async () => {
    vi.useFakeTimers();
    const mounted = mountEditor("");
    try {
      mounted.settings.updateEditorSettings({
        sqlCompletionEnabled: true,
        completionTriggerMode: "require-prefix",
        completionAutoActivationDelayMs: 120,
      });
      mounted.input.focus();
      mounted.input.dispatchEvent(new FocusEvent("focus"));
      await nextTick();

      // Trailing space without prefix stays silent under require-prefix.
      await setInputValue(mounted.input, "status ");
      await vi.advanceTimersByTimeAsync(200);
      await nextTick();
      expect(mounted.suggestionItems()).toEqual([]);

      // Typing a prefix opens column suggestions only after the configured delay.
      await setInputValue(mounted.input, "st");
      await vi.advanceTimersByTimeAsync(100);
      await nextTick();
      expect(mounted.suggestionItems()).toEqual([]);
      await vi.advanceTimersByTimeAsync(30);
      await nextTick();
      expect(mounted.suggestionItems().some((text) => text.includes("status"))).toBe(true);

      // Switching to positional allows operator suggestions after a column name + space.
      mounted.settings.updateEditorSettings({ completionTriggerMode: "positional" });
      await nextTick();
      await setInputValue(mounted.input, "status ");
      await vi.advanceTimersByTimeAsync(130);
      await nextTick();
      expect(mounted.suggestionItems().some((text) => text.includes("="))).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("uses the configured triggerCompletion shortcut in manual mode and does not swallow keys when disabled", async () => {
    vi.useFakeTimers();
    const mounted = mountEditor("");
    try {
      mounted.settings.updateEditorSettings({
        sqlCompletionEnabled: true,
        completionTriggerMode: "manual",
        completionAutoActivationDelayMs: 0,
      });
      mounted.input.focus();
      mounted.input.dispatchEvent(new FocusEvent("focus"));
      await nextTick();

      // Typing does not auto-open in manual mode.
      await setInputValue(mounted.input, "st");
      await vi.advanceTimersByTimeAsync(50);
      await nextTick();
      expect(mounted.suggestionItems()).toEqual([]);

      // Default shortcut (Alt+/) triggers suggestions and calls preventDefault.
      const defaultTrigger = new KeyboardEvent("keydown", { key: "/", code: "Slash", altKey: true, cancelable: true, bubbles: true });
      mounted.input.dispatchEvent(defaultTrigger);
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(defaultTrigger.defaultPrevented).toBe(true);
      expect(mounted.suggestionItems().some((text) => text.includes("status"))).toBe(true);

      // Turning off sqlCompletionEnabled immediately dismisses open suggestions.
      mounted.settings.updateEditorSettings({ sqlCompletionEnabled: false });
      await nextTick();
      expect(mounted.suggestionItems()).toEqual([]);

      // While disabled, the trigger shortcut is not swallowed and opens nothing.
      const disabledTrigger = new KeyboardEvent("keydown", { key: "/", code: "Slash", altKey: true, cancelable: true, bubbles: true });
      mounted.input.dispatchEvent(disabledTrigger);
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(disabledTrigger.defaultPrevented).toBe(false);
      expect(mounted.suggestionItems()).toEqual([]);

      // Custom configured shortcut (Ctrl+Space) works once re-enabled.
      mounted.settings.updateEditorSettings({
        sqlCompletionEnabled: true,
        shortcuts: { ...mounted.settings.editorSettings.shortcuts, triggerCompletion: "Ctrl+Space" },
      });
      await nextTick();
      const customTrigger = new KeyboardEvent("keydown", { key: " ", code: "Space", ctrlKey: true, cancelable: true, bubbles: true });
      mounted.input.dispatchEvent(customTrigger);
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(customTrigger.defaultPrevented).toBe(true);
      expect(mounted.suggestionItems().some((text) => text.includes("status"))).toBe(true);
    } finally {
      mounted.unmount();
    }
  });
});
