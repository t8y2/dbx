// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import EditorGotoLinePanel from "../EditorGotoLinePanel.vue";
import { useSettingsStore } from "@/stores/settingsStore";

let app: App | undefined;
let host: HTMLElement | undefined;
const focusEditor = vi.fn();

async function openPanel(shortcut?: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  if (shortcut) useSettingsStore(pinia).editorSettings.shortcuts.gotoLine = shortcut;
  const view = { state: EditorState.create({ doc: "select 1;" }), focus: focusEditor } as unknown as EditorView;
  const panel = ref<InstanceType<typeof EditorGotoLinePanel>>();
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(EditorGotoLinePanel, { ref: panel, view }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  app.mount(host);
  panel.value!.openGotoLine();
  await nextTick();
  return host.querySelector("input")!;
}

function press(input: HTMLInputElement, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  input.dispatchEvent(event);
  return event;
}

afterEach(() => {
  app?.unmount();
  host?.remove();
  focusEditor.mockClear();
  app = undefined;
  host = undefined;
});

describe("EditorGotoLinePanel shortcut", () => {
  it.each([
    { platform: "Win32", modifiers: { ctrlKey: true } },
    { platform: "MacIntel", modifiers: { metaKey: true, altKey: true } },
  ])("keeps a second go-to-line press away from the webview on $platform", async ({ platform, modifiers }) => {
    const platformGetter = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    try {
      const input = await openPanel();

      expect(press(input, { key: "g", code: "KeyG", ...modifiers }).defaultPrevented).toBe(true);
      expect(press(input, { key: "1", code: "Digit1" }).defaultPrevented).toBe(false);
    } finally {
      platformGetter.mockRestore();
    }
  });

  it("follows a rebound shortcut", async () => {
    const input = await openPanel("Alt+L");

    expect(press(input, { key: "l", code: "KeyL", altKey: true }).defaultPrevented).toBe(true);
    expect(press(input, { key: "g", code: "KeyG", ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it("does not let Enter or Escape handling swallow a rebound shortcut", async () => {
    const input = await openPanel("Alt+Escape");

    expect(press(input, { key: "Escape", code: "Escape", altKey: true }).defaultPrevented).toBe(true);
    // Closing the panel hands the focus back to the editor.
    expect(focusEditor).not.toHaveBeenCalled();
  });

  it("keeps the input focused when the rest of the panel is clicked", async () => {
    const input = await openPanel();
    const mousedown = (target: Element) => {
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(mousedown(host!.querySelector(".editor-goto-line-panel span")!)).toBe(true);
    expect(mousedown(input)).toBe(false);
  });
});
