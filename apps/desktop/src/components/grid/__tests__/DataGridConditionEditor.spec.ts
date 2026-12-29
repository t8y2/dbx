// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import DataGridConditionEditor from "../DataGridConditionEditor.vue";

it.each([
  ["inline WHERE", "where", ""],
  ["inline ORDER BY", "orderBy", ""],
  ["expanded WHERE", "where", "status = 1 AND\n"],
] as const)("preserves typing and backspace in %s while suggestions are open", async (_label, kind, prefix) => {
  const value = ref<string>(prefix);
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(DataGridConditionEditor, { kind, columns: ["id", "user_id"], historyScope: {}, modelValue: value.value, "onUpdate:modelValue": (next: string) => (value.value = next) }));
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  app.mount(host);

  const inline = host.querySelector("textarea")!;
  inline.focus();
  // A multiline condition moves focus to the teleported editor.
  const input = prefix
    ? await vi.waitFor(() => {
        const overlay = document.querySelector<HTMLTextAreaElement>(".data-grid-topbar-condition-input--expanded");
        expect(overlay).toBe(document.activeElement);
        return overlay!;
      })
    : inline;

  for (const suffix of ["i", "id", "i", ""]) {
    const draft = prefix + suffix;
    input.value = draft;
    input.addEventListener("select", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.setSelectionRange(draft.length, draft.length);

    // Chromium can flush a render between capture and v-model. Split the
    // dispatch to reproduce that checkpoint in happy-dom.
    input.addEventListener("input", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(input.value).toBe(draft);
    expect(input.selectionStart).toBe(draft.length);

    input.dispatchEvent(new Event("input", { bubbles: true }));
    // Let the previous keystroke and any overlay layout updates finish before the next native event.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(value.value).toBe(draft);
    if (suffix === "i") await vi.waitFor(() => expect(input.getAttribute("aria-expanded")).toBe("true"));
  }
});
