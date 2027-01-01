// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { it, expect, vi } from "vitest";
import JsonModelDialog from "../JsonModelDialog.vue";

const { copy, toast } = vi.hoisted(() => ({ copy: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: copy }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", () => {
  const pass = (_props: unknown, { slots }: { slots: { default: () => unknown } }) => slots.default();
  return { Dialog: pass, DialogContent: pass, DialogHeader: pass, DialogTitle: pass, DialogFooter: pass };
});

it("generates from a sample, updates the preview and copies only current valid code without a connection", async () => {
  const host = document.createElement("div");
  const app = createApp({ render: () => h(JsonModelDialog, { open: true }) });
  const button = (label: string) => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(label))!;
  const set = async (field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
    field.value = value;
    field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    await nextTick();
  };
  try {
    app.mount(host);
    const input = host.querySelector("textarea")!;
    const preview = () => host.querySelector("pre")?.textContent;
    const copyButton = button("modelGeneration.copy");
    expect(copyButton.disabled).toBe(true);
    button("tableToolbox.jsonExample").click();
    await nextTick();
    expect(input.value).toContain("{");
    expect(copyButton.disabled).toBe(false);
    await set(input, '{"<img src=x>":true}');
    await set(host.querySelector("select")!, "typescript");
    await set(host.querySelector("input")!, "demo_user");
    expect(preview()).toContain("export interface DemoUser");
    expect(host.querySelector("img")).toBeNull();
    const code = preview();
    copyButton.click();
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(code));
    await set(input, "{oops");
    expect(copyButton.disabled).toBe(true);
    expect(preview()).toBeFalsy();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("tableToolbox.jsonInvalid");
    copyButton.click();
    expect(copy).toHaveBeenCalledTimes(1);
    await set(input, '{"active":true}');
    await set(host.querySelector("select")!, "java");
    expect(preview()).toContain("public Boolean active;");
    copy.mockRejectedValueOnce(new Error("denied"));
    copyButton.click();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("grid.copyFailed", 5000));
    await set(input, '{"":1}');
    expect(copyButton.disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("tableToolbox.jsonEmptyJavaKey");
    await set(host.querySelector("select")!, "typescript");
    expect(copyButton.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    button("common.clear").click();
    await nextTick();
    expect(input.value).toBe("");
    expect(preview()).toBeFalsy();
  } finally {
    app.unmount();
  }
});
