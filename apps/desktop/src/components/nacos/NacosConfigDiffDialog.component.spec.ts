// @vitest-environment happy-dom

import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { copyToClipboard } from "@/lib/common/clipboard";
import NacosConfigDiffDialog from "./NacosConfigDiffDialog.vue";

vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));

it("copies an empty merge draft after taking the incoming deletion", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(NacosConfigDiffDialog, { open: true, before: "old=value\n", after: "", mergeDraft: true, showConfirm: false }));
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.clearAllMocks();
  });
  app.use(createPinia()).use(i18n).mount(host);

  const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  const copy = await vi.waitFor(() => {
    const copy = button(i18n.global.t("nacos.copyDraft"));
    expect(copy).toBeDefined();
    return copy!;
  });
  expect(copy.disabled).toBe(true);
  const takeIncoming = [...document.querySelectorAll("label")].find((label) => label.textContent?.trim() === i18n.global.t("nacos.takeIncomingLine"));
  expect(takeIncoming).toBeDefined();
  takeIncoming!.querySelector("input")!.click();
  await nextTick();

  const preview = document.querySelector("pre[data-native-clipboard]");
  expect(preview?.textContent).toBe("");
  expect(copy.disabled).toBe(false);
  copy.click();
  await vi.waitFor(() => expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(""));
});
