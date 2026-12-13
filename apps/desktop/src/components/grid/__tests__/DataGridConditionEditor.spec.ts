// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import DataGridConditionEditor from "@/components/grid/DataGridConditionEditor.vue";
import type { DataGridConditionHistoryKind } from "@/lib/dataGrid/dataGridConditionHistory";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

function mountEditor(kind: DataGridConditionHistoryKind, initialValue: string, options: { columns?: string[]; identifierQuote?: string } = {}) {
  const value = ref(initialValue);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(
    defineComponent({
      setup() {
        return () =>
          h(DataGridConditionEditor, {
            kind,
            modelValue: value.value,
            "onUpdate:modelValue": (nextValue: string) => (value.value = nextValue),
            historyScope: {},
            columns: options.columns,
            identifierQuote: options.identifierQuote,
          });
      },
    }),
  );
  app.mount(host);
  mountedApps.push({ app, host });
  return { value, input: host.querySelector("textarea") as HTMLTextAreaElement, host };
}

function mockTextareaMetrics(input: HTMLTextAreaElement, options: { clientWidth: number; scrollWidth?: number; clientHeight?: number; scrollHeight?: number }) {
  Object.defineProperties(input, {
    clientWidth: { configurable: true, value: options.clientWidth },
    scrollWidth: { configurable: true, value: options.scrollWidth ?? options.clientWidth },
    clientHeight: { configurable: true, value: options.clientHeight ?? 24 },
    scrollHeight: { configurable: true, value: options.scrollHeight ?? 24 },
  });
  input.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: options.clientWidth,
      bottom: options.clientHeight ?? 24,
      width: options.clientWidth,
      height: options.clientHeight ?? 24,
      toJSON: () => ({}),
    }) as DOMRect;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
});

describe("DataGridConditionEditor quote completion", () => {
  it("does not open suggestions for a programmatic value update while unfocused", async () => {
    const { value, input } = mountEditor("where", "", { columns: ["status", "started_at"] });

    value.value = "sta";
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    input.focus();
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new Event("select", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(2));
  });

  it("inserts paired quotes in WHERE and places the caret between them", async () => {
    const { value, input } = mountEditor("where", "id = ");
    input.focus();
    input.setSelectionRange(5, 5);

    const event = new KeyboardEvent("keydown", { key: "'", bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    await nextTick();

    expect(event.defaultPrevented).toBe(true);
    expect(value.value).toBe("id = ''");
    expect(input.selectionStart).toBe(6);
    expect(input.selectionEnd).toBe(6);
  });

  it("wraps selected WHERE text and skips an existing closing quote", async () => {
    const { value, input } = mountEditor("where", "name");
    input.focus();
    input.setSelectionRange(0, 4);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: '"', bubbles: true, cancelable: true }));
    await nextTick();

    expect(value.value).toBe('"name"');
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(5);

    input.setSelectionRange(5, 5);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: '"', bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe('"name"');
    expect(input.selectionStart).toBe(6);
  });

  it("does not intercept quotes in ORDER BY", () => {
    const { value, input } = mountEditor("orderBy", "name");
    input.focus();
    input.setSelectionRange(4, 4);

    const event = new KeyboardEvent("keydown", { key: '"', bubbles: true, cancelable: true });
    input.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(value.value).toBe("name");
  });

  it.each([
    ["where", "z", { ctrlKey: true }],
    ["orderBy", "z", { metaKey: true }],
    ["where", "z", { ctrlKey: true, shiftKey: true }],
    ["orderBy", "y", { ctrlKey: true }],
  ] as const)("keeps %s undo/redo shortcuts in the condition editor", (kind, key, modifiers) => {
    const { input, host } = mountEditor(kind, "id = 123");
    let bubbled = 0;
    host.addEventListener("keydown", () => bubbled++);

    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
    input.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(bubbled).toBe(0);
  });

  it("keeps WHERE and ORDER BY undo history independent", async () => {
    const where = mountEditor("where", "id = 123");
    const orderBy = mountEditor("orderBy", "id ASC");

    where.input.value = "id = 456";
    where.input.dispatchEvent(new Event("input", { bubbles: true }));
    orderBy.input.value = "id DESC";
    orderBy.input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    orderBy.input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(where.value.value).toBe("id = 456");
    expect(orderBy.value.value).toBe("id ASC");

    orderBy.input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(where.value.value).toBe("id = 456");
    expect(orderBy.value.value).toBe("id DESC");
  });

  it("collapses a continuous typing run into a single undo step", async () => {
    const { value, input } = mountEditor("where", "id = 123");
    input.focus();

    for (const next of ["id = 1", "id = 12", "id = 124"]) {
      input.value = next;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await nextTick();
    expect(value.value).toBe("id = 124");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    await nextTick();

    expect(value.value).toBe("id = 123");
  });

  it("starts a new undo step once the condition is applied", async () => {
    const { value, input } = mountEditor("where", "id = 123");
    input.focus();
    input.value = "id = 124";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();

    input.value = "id = 125";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe("id = 124");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe("id = 123");
  });

  it("keeps one undo step across the expanded/collapsed focus swap", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const textWidth = (this.textContent?.length ?? 0) * 8;
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : textWidth;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const start = "abcdefghijklmnopqrstuvwxyz0123456789";
    const { value, input } = mountEditor("where", start);
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.focus();
    input.dispatchEvent(new Event("focus", { bubbles: true }));
    await nextTick();
    await nextTick();
    const overlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement | null;
    expect(overlay).toBeTruthy();

    input.value = `${start}x`;
    input.setSelectionRange(37, 37);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // Swapping focus to the teleported overlay blurs the collapsed textarea
    // mid-run; that must not split the typing run into a second undo step.
    overlay!.dispatchEvent(new Event("blur", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const activeOverlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement;
    activeOverlay.value = `${start}xy`;
    activeOverlay.setSelectionRange(38, 38);
    activeOverlay.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    await nextTick();
    expect(value.value).toBe(`${start}xy`);

    activeOverlay.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    await nextTick();

    expect(value.value).toBe(start);
  });

  it("keeps the caret at the end when the text shrinks below the expanded selection", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const textWidth = (this.textContent?.length ?? 0) * 8;
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : textWidth;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { value, input } = mountEditor("where", "abcdefghijklmnopqrstuvwxyz0123456789");
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.focus();
    input.dispatchEvent(new Event("focus", { bubbles: true }));
    await nextTick();
    await nextTick();
    const overlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement | null;
    expect(overlay).toBeTruthy();
    overlay!.focus();
    overlay!.setSelectionRange(0, 36);
    overlay!.dispatchEvent(new Event("select", { bubbles: true }));
    await nextTick();

    // The whole selected text is replaced by a much shorter value without a
    // fresh caret sync, and the editor collapses again.
    mockTextareaMetrics(input, { clientWidth: 320, scrollWidth: 80 });
    value.value = "i";
    await nextTick();
    await nextTick();
    await nextTick();

    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(1);
  });

  it("passes the textarea caret range through when accepting a suggestion", async () => {
    const { value, input } = mountEditor("where", "", { columns: ["customer_id"] });
    input.focus();
    input.value = "status = 1 AND cus";
    input.setSelectionRange(18, 18);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')?.textContent).toContain("customer_id"));

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    await nextTick();

    expect(value.value).toBe("status = 1 AND customer_id");
    expect(input.selectionStart).toBe(26);
    expect(input.selectionEnd).toBe(26);
  });

  it("starts with the first suggestion selected and moves to the second item on ArrowDown", async () => {
    const { value, input } = mountEditor("orderBy", "", { columns: ["name", "namespace"] });
    input.focus();
    input.value = "na";
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(2));
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("name");
    expect(value.value).toBe("na");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await nextTick();
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("name");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe("namespace");
  });

  it("prints the Tab keycap on the suggestion Tab would accept", async () => {
    const { value, input } = mountEditor("where", "", { columns: ["status"] });
    input.focus();
    input.value = "status ";
    input.setSelectionRange(7, 7);
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(12));
    const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    // Nothing is highlighted yet, but Tab still accepts the first row.
    expect(options()[0].querySelector("kbd")?.getAttribute("data-key")).toBe("Tab");
    expect(options()[1].querySelector("kbd")).toBeNull();

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await nextTick();
    expect(options()[0].querySelector("kbd")?.getAttribute("data-key")).toBe("Tab");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await nextTick();
    expect(options()[0].querySelector("kbd")).toBeNull();
    expect(options()[1].querySelector("kbd")?.getAttribute("data-key")).toBe("Tab");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe("status <> ");
  });

  it("selects the first WHERE field suggestion with Enter", async () => {
    const { value, input } = mountEditor("where", "", { columns: ["customer_id", "customer_name"] });
    input.focus();
    input.value = "cus";
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(2));
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("customer_id");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe("customer_id");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("does not select a suggestion just because the dropdown appears under the mouse", async () => {
    const { value, input } = mountEditor("orderBy", "", { columns: ["name", "namespace"] });
    input.focus();
    input.value = "na";
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(2));
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("name");
    const firstOption = document.querySelector('[role="option"]') as HTMLElement;
    firstOption.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("name");
    expect(firstOption.className).not.toContain("bg-gray-200");
    expect(firstOption.className).toContain("bg-accent");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    expect(value.value).toBe("name");

    const secondEditor = mountEditor("orderBy", "", { columns: ["name", "namespace"] });
    secondEditor.input.focus();
    secondEditor.input.value = "na";
    secondEditor.input.setSelectionRange(2, 2);
    secondEditor.input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(2));
    const nextFirstOption = document.querySelector('[role="option"]') as HTMLElement;
    nextFirstOption.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("name");
  });

  it("keeps suggestions closed after Enter applies a complete condition", async () => {
    const { input } = mountEditor("where", "", { columns: ["id", "order0", "status"] });
    input.focus();
    input.value = "order";
    input.setSelectionRange(5, 5);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(1));

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    input.setSelectionRange(0, 0);
    input.dispatchEvent(new Event("select", { bubbles: true }));
    await nextTick();

    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("preserves continuous input when the expanded editor collapses", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const textWidth = (this.textContent?.length ?? 0) * 8;
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : textWidth;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { value, input } = mountEditor("where", "abcdefghijklmnopqrstuvwxyz0123456789");
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("select", { bubbles: true }));
    input.dispatchEvent(new Event("focus", { bubbles: true }));

    await nextTick();
    await nextTick();
    const overlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement | null;
    expect(overlay).toBeTruthy();

    overlay!.value = "i";
    overlay!.setSelectionRange(1, 1);
    overlay!.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    await nextTick();

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(1);
    input.value = "id";
    input.setSelectionRange(2, 2);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    expect(value.value).toBe("id");
    expect(input.selectionStart).toBe(2);
    vi.unstubAllGlobals();
  });

  it("keeps the caret before the closing quote when a deletion collapses the WHERE input", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const width = (this.textContent?.length ?? 0) * 8;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    const { value, input } = mountEditor("where", "body = 'abcabcabc'");
    mockTextareaMetrics(input, { clientWidth: 136 });
    input.focus();
    const overlay = await vi.waitFor(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(".data-grid-topbar-condition-input--expanded");
      expect(textarea).toBe(document.activeElement);
      return textarea!;
    });
    overlay.setSelectionRange(17, 17);

    // Emulate the native deletion, which moves the caret without a select event.
    overlay.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    overlay.value = "body = 'abcabcab'";
    overlay.setSelectionRange(16, 16);

    // Chromium can flush Vue's model update before the separate bubbling input handler.
    overlay.addEventListener(
      "input",
      (event) => {
        event.stopImmediatePropagation();
        value.value = overlay.value;
      },
      { capture: true, once: true },
    );
    overlay.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward", bubbles: true }));

    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    expect(overlay.isConnected).toBe(false);
    expect(input.value).toBe("body = 'abcabcab'");
    expect(input.selectionStart).toBe(16);
    expect(input.selectionEnd).toBe(16);
  });

  it("does not revert typed or deleted text when the suggestion dropdown is open (#17002)", async () => {
    const { value, input } = mountEditor("where", "", { columns: ["id", "user_id", "box_ids", "times"] });
    input.focus();
    input.value = "i";
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "i", bubbles: true }));

    await vi.waitFor(() => {
      expect(input.getAttribute("aria-expanded")).toBe("true");
      expect(document.body.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
    });

    // Chromium runs a microtask checkpoint between the capture-phase input
    // listener and v-model's bubbling input listener. Stopping after capture
    // and flushing nextTick simulates that exact window before v-model reads
    // textarea.value.
    input.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.value = "id";
    input.setSelectionRange(2, 2);
    input.addEventListener("input", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "d", bubbles: true }));
    await nextTick();
    await nextTick();

    expect(input.value).toBe("id");
    expect(input.selectionStart).toBe(2);

    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "d", bubbles: true }));
    await nextTick();
    expect(value.value).toBe("id");
    expect(input.value).toBe("id");

    // Reopen suggestions at "i", then verify Backspace is also preserved across
    // the capture-to-bubble microtask checkpoint.
    input.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.value = "i";
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward", bubbles: true }));
    await vi.waitFor(() => expect(input.getAttribute("aria-expanded")).toBe("true"));

    input.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.value = "";
    input.setSelectionRange(0, 0);
    input.addEventListener("input", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward", bubbles: true }));
    await nextTick();
    await nextTick();

    expect(input.value).toBe("");
    expect(input.selectionStart).toBe(0);

    input.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward", bubbles: true }));
    await nextTick();
    expect(value.value).toBe("");
    expect(input.value).toBe("");
  });

  it("does not revert typed text in the expanded overlay when suggestions are open (#17002)", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const width = (this.textContent?.length ?? 0) * 8;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    const { value, input } = mountEditor("where", "user_id = 200105 AND ", { columns: ["id", "user_id", "box_ids", "times"] });
    mockTextareaMetrics(input, { clientWidth: 120 });
    input.focus();
    const overlay = await vi.waitFor(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(".data-grid-topbar-condition-input--expanded");
      expect(textarea).toBe(document.activeElement);
      return textarea!;
    });

    overlay.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    overlay.value = "user_id = 200105 AND i";
    overlay.setSelectionRange(22, 22);
    overlay.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "i", bubbles: true }));
    await vi.waitFor(() => expect(overlay.getAttribute("aria-expanded")).toBe("true"));

    overlay.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    overlay.value = "user_id = 200105 AND id";
    overlay.setSelectionRange(23, 23);
    overlay.addEventListener("input", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    overlay.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "d", bubbles: true }));
    await nextTick();
    await nextTick();

    expect(overlay.value).toBe("user_id = 200105 AND id");
    expect(overlay.selectionStart).toBe(23);

    overlay.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "d", bubbles: true }));
    await nextTick();
    expect(value.value).toBe("user_id = 200105 AND id");
  });

  it("expands when a multiline value is pasted even if each line fits", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const width = 320;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { input } = mountEditor("where", "where id in ()");
    mockTextareaMetrics(input, { clientWidth: 320, scrollWidth: 320, clientHeight: 24, scrollHeight: 72 });
    input.focus();
    await nextTick();
    expect(document.body.querySelector(".data-grid-topbar-condition-input--expanded")).toBeNull();

    input.value = "where id in (60792411\n580019433\n1035062084)";
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await nextTick();
    await nextTick();

    expect(document.body.querySelector(".data-grid-topbar-condition-input--expanded")).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it("preserves the caret offset when focus moves into the expanded textarea", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : 140;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { input } = mountEditor("where", "abcdefghijklmnopqrstuvwxyz0123456789");
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.focus();
    input.setSelectionRange(30, 30);
    input.dispatchEvent(new Event("select", { bubbles: true }));
    input.dispatchEvent(new Event("focus", { bubbles: true }));

    await nextTick();
    await nextTick();
    const overlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement | null;

    expect(overlay).toBeTruthy();
    expect(document.activeElement).toBe(overlay);
    expect(overlay?.selectionStart).toBe(30);
    expect(overlay?.selectionEnd).toBe(30);
    vi.unstubAllGlobals();
  });

  it("does not carry the collapsed horizontal scroll into the expanded highlight layer", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const textWidth = (this.textContent?.length ?? 0) * 8;
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : textWidth;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { input } = mountEditor("where", "test_item_id=12 and test_item_name=''");
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.scrollLeft = 128;
    input.dispatchEvent(new Event("scroll", { bubbles: true }));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("focus", { bubbles: true }));

    await nextTick();
    await nextTick();

    const expandedHighlight = document.body.querySelector(".data-grid-condition-highlight--expanded") as HTMLElement | null;
    expect(expandedHighlight).toBeTruthy();
    expect(expandedHighlight?.style.transform).toBe("translate(0px, 0px)");
    vi.unstubAllGlobals();
  });

  it("compensates the expanded highlight layer for the textarea scrollbar", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const textWidth = (this.textContent?.length ?? 0) * 8;
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : textWidth;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { input } = mountEditor("where", "test_item_id=12 and test_item_name=''");
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("focus", { bubbles: true }));

    await nextTick();
    await nextTick();

    const overlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement | null;
    const expandedHighlight = document.body.querySelector(".data-grid-condition-highlight--expanded") as HTMLElement | null;
    expect(overlay).toBeTruthy();
    expect(expandedHighlight).toBeTruthy();

    // A vertical scrollbar takes content width away from the textarea but not
    // from the plain-div highlight layer. Both wrap with `pre-wrap` +
    // `overflow-wrap: anywhere`, so unless the layer gives up the same width the
    // two break at different characters and the caret drifts off the visible text.
    Object.defineProperties(overlay as HTMLTextAreaElement, {
      offsetWidth: { configurable: true, value: 178 },
      clientWidth: { configurable: true, value: 168 },
    });
    overlay?.dispatchEvent(new Event("input", { bubbles: true }));

    await nextTick();
    await nextTick();
    await nextTick();

    expect(expandedHighlight?.style.getPropertyValue("--data-grid-condition-highlight-scrollbar")).toBe("10px");

    // When the overlay fits without a scrollbar, the compensation resets to 0px
    Object.defineProperties(overlay as HTMLTextAreaElement, {
      offsetWidth: { configurable: true, value: 168 },
      clientWidth: { configurable: true, value: 168 },
    });
    overlay?.dispatchEvent(new Event("input", { bubbles: true }));

    await nextTick();
    await nextTick();
    await nextTick();

    expect(expandedHighlight?.style.getPropertyValue("--data-grid-condition-highlight-scrollbar")).toBe("0px");
    vi.unstubAllGlobals();
  });

  it("resets scrollbar compensation after fitExpandedHeightToOverlay eliminates overflow", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const textWidth = (this.textContent?.length ?? 0) * 8;
      const width = this.classList.contains("data-grid-topbar-condition-pane--expanded") ? 160 : textWidth;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 24, width, height: 24, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    const { input } = mountEditor("where", "test_item_id=12 and test_item_name=''");
    mockTextareaMetrics(input, { clientWidth: 80, scrollWidth: 320 });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("focus", { bubbles: true }));

    await nextTick();
    await nextTick();

    const overlay = document.body.querySelector(".data-grid-topbar-condition-input--expanded") as HTMLTextAreaElement | null;
    const expandedHighlight = document.body.querySelector(".data-grid-condition-highlight--expanded") as HTMLElement | null;
    expect(overlay).toBeTruthy();
    expect(expandedHighlight).toBeTruthy();

    let clientW = 160;
    Object.defineProperties(overlay as HTMLTextAreaElement, {
      offsetWidth: { configurable: true, value: 177 },
      clientWidth: { configurable: true, get: () => clientW },
      scrollHeight: { configurable: true, value: 80 },
      clientHeight: { configurable: true, value: 56 },
    });

    overlay?.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();

    // After fitExpandedHeightToOverlay increases height, the scrollbar disappears and clientWidth widens
    clientW = 177;
    Object.defineProperties(overlay as HTMLTextAreaElement, {
      clientHeight: { configurable: true, value: 80 },
    });

    await nextTick();
    await nextTick();

    expect(expandedHighlight?.style.getPropertyValue("--data-grid-condition-highlight-scrollbar")).toBe("0px");
    vi.unstubAllGlobals();
  });
});

describe("DataGridConditionEditor Chinese column matching", () => {
  function mountChineseColumns() {
    return mountEditor("where", "", { columns: ["总租金", "租赁日期", "amount"] });
  }

  async function typeToken(input: HTMLTextAreaElement, token: string) {
    input.focus();
    input.value = token;
    input.setSelectionRange(token.length, token.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("matches a single Han character anywhere in the column name", async () => {
    const { input } = mountChineseColumns();
    await typeToken(input, "金");

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(1));
    expect(document.querySelector('[role="option"]')?.textContent).toContain("总租金");
  });

  it("matches pinyin initials and initials subsequences", async () => {
    const { input } = mountChineseColumns();
    await typeToken(input, "zzj");

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(1));
    expect(document.querySelector('[role="option"]')?.textContent).toContain("总租金");

    await typeToken(input, "zj");
    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(1));
    expect(document.querySelector('[role="option"]')?.textContent).toContain("总租金");
  });

  it("still matches plain English columns", async () => {
    const { input } = mountChineseColumns();
    await typeToken(input, "am");

    await vi.waitFor(() => expect(document.querySelectorAll('[role="option"]')).toHaveLength(1));
    expect(document.querySelector('[role="option"]')?.textContent).toContain("amount");
  });
});
