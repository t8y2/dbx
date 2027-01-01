// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import DataGridValueTransform from "../DataGridValueTransform.vue";

it("only shows the JSON option while cleaning controls and never reuses a prior preview", async () => {
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const identity = ref("0:0");
  const open = ref(true);
  const source = '\u0000{"value":"a\u0001b","id":9007199254740993}';
  const app = createApp(() =>
    h(DataGridValueTransform, {
      identity: identity.value,
      source,
      open: open.value,
      "onUpdate:open": (value: boolean) => {
        open.value = value;
      },
    }),
  );
  const host = document.body.appendChild(document.createElement("div"));
  app.use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  const select = host.querySelector<HTMLSelectElement>("[data-cell-transform-kind]")!;
  const checkbox = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]');
  const result = () => host.querySelectorAll("textarea")[1]?.value;
  const choose = async (value: string) => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
  };
  const convert = async () => {
    [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("cellTransform.convert"))!.click();
    await nextTick();
  };
  expect(checkbox()).toBeNull();
  await choose("stripControls");
  expect(checkbox()?.checked).toBe(false);
  await convert();
  expect(result()).toBe('{"value":"ab","id":9007199254740993}');
  checkbox()!.click();
  await nextTick();
  expect(result()).toBeUndefined();
  await convert();
  expect(result()).toBe('{\n  "value": "ab",\n  "id": 9007199254740993\n}');
  await choose("json");
  expect(checkbox()).toBeNull();
  expect(result()).toBeUndefined();
  await convert();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector("textarea")!.value).toBe(source);
  identity.value = "1:0";
  await nextTick();
  expect(open.value).toBe(false);
});
