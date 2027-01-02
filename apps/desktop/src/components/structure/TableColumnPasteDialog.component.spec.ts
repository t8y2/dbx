// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import i18n, { setLocale } from "@/i18n";
import { expect, it, vi } from "vitest";
import { createPastedColumnDrafts, parseTableColumnDefinitions } from "@/lib/table/tableColumnDefinitionPaste";
import TableColumnPasteDialog from "./TableColumnPasteDialog.vue";

vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "div", DialogTitle: "h2", DialogDescription: "p", DialogFooter: "footer" }));
vi.mock("@/components/ui/tooltip", () => ({ Tooltip: "div", TooltipContent: "div", TooltipTrigger: "div" }));

it("shows mixed clipboard input and requires fresh confirmation after changing it", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const onImport = vi.fn();
  const existingColumns = createPastedColumnDrafts(parseTableColumnDefinitions("Title TEXT").columns, () => "1");
  const initialText = "title VARCHAR(80), body TEXT";
  const app = createApp(() => h(TableColumnPasteDialog, { open: true, disabled: false, existingColumns, initialText, onImport }));
  await setLocale("zh-CN");
  app.use(i18n).mount(root);
  try {
    const input = root.querySelector<HTMLTextAreaElement>("[data-column-paste-input]")!;
    const submit = root.querySelector<HTMLButtonElement>("[data-column-paste-submit]")!;
    const replace = root.querySelector<HTMLInputElement>("[data-column-paste-replace]")!;
    expect(submit.textContent).toBe("确定");
    expect(input.value).toEqual(initialText);
    expect(replace.checked).toBe(false);
    expect(submit.disabled).toBe(true);
    replace.click();
    await nextTick();
    expect(submit.disabled).toBe(false);
    input.value = "title VARCHAR(120), body TEXT";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(replace.checked).toBe(false);
    expect(submit.disabled).toBe(true);
    expect(onImport).not.toHaveBeenCalled();
    replace.click();
    await nextTick();
    submit.click();
    expect(onImport).toHaveBeenCalledWith(input.value, expect.stringContaining("new:1"));
  } finally {
    app.unmount();
    root.remove();
  }
});
