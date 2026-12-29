// @vitest-environment happy-dom
import { createApp, h, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import ConnectionParametersDialog from "./ConnectionParametersDialog.vue";

let app: App | undefined;

function button(label: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")).find((element) => element.textContent?.trim() === label);
}

function mount(modelValue: string, initialParameter: string) {
  const open = ref(true);
  const applied = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(ConnectionParametersDialog, { open: open.value, "onUpdate:open": (value: boolean) => (open.value = value), modelValue, initialParameter, context: { db_type: "mysql" }, onApply: applied }),
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(host);
  return { open, applied };
}

function selectedParameter() {
  return document.querySelector("[role='region'][aria-label='Selected parameter'] h3")?.textContent;
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
});

it("selects a configured charset row and cancels without applying", async () => {
  const { open, applied } = mount("charset=utf8mb4&time_zone=UTC", "charset");
  await vi.waitFor(() => expect(selectedParameter()).toBe("charset"));
  button("Cancel")!.click();
  expect(open.value).toBe(false);
  expect(applied).not.toHaveBeenCalled();
});

it("selects the default charset row when no override is configured", async () => {
  const { open, applied } = mount("time_zone=UTC", "charset");
  await vi.waitFor(() => expect(selectedParameter()).toBe("charset"));
  expect(button("Use default")).toBeUndefined();
  button("Apply")!.click();
  expect(applied).toHaveBeenCalledWith("time_zone=UTC");
  expect(open.value).toBe(false);
});

it("falls back to the first row when the requested parameter is unavailable", async () => {
  mount("time_zone=UTC", "missing");
  await vi.waitFor(() => expect(selectedParameter()).toBe("time_zone"));
});
