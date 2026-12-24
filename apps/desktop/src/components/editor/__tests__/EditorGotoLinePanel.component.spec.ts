// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import EditorGotoLinePanel from "../EditorGotoLinePanel.vue";
import { useSettingsStore } from "@/stores/settingsStore";

let app: App | undefined;
let host: HTMLElement | undefined;

async function openPanel(shortcut?: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  if (shortcut) useSettingsStore(pinia).editorSettings.shortcuts.gotoLine = shortcut;
  const view = { state: EditorState.create({ doc: "select 1;" }), focus() {} } as unknown as EditorView;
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
  app = undefined;
  host = undefined;
});

describe("EditorGotoLinePanel shortcut", () => {
  it("keeps a second go-to-line press away from the webview", async () => {
    const input = await openPanel();
    const isMac = navigator.platform.toUpperCase().includes("MAC");

    expect(press(input, { key: "g", code: "KeyG", ctrlKey: !isMac, metaKey: isMac }).defaultPrevented).toBe(true);
    expect(press(input, { key: "1", code: "Digit1" }).defaultPrevented).toBe(false);
  });

  it("follows a rebound shortcut", async () => {
    const input = await openPanel("Alt+L");

    expect(press(input, { key: "l", code: "KeyL", altKey: true }).defaultPrevented).toBe(true);
    expect(press(input, { key: "g", code: "KeyG", ctrlKey: true }).defaultPrevented).toBe(false);
  });
});
