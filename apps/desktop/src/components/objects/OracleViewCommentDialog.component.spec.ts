// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { describe, expect, it, vi } from "vitest";
import OracleViewCommentDialog from "./OracleViewCommentDialog.vue";

vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "div", DialogTitle: "h2", DialogDescription: "p", DialogFooter: "footer" }));
const target = { connectionId: "mock", schema: "Demo", database: "orcl", name: "Orders" };
const original = { revision: 1, objectId: "2", comment: "old" };
async function mount(load: () => Promise<typeof original>, save: () => Promise<boolean>) {
  const root = document.createElement("div");
  const onClose = vi.fn();
  const app = createApp(() => h(OracleViewCommentDialog, { target, load, save, onClose }));
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false })).mount(root);
  await Promise.resolve();
  await nextTick();
  return { root, app, onClose, button: root.querySelector<HTMLButtonElement>("[data-view-comment-save]")! };
}

describe("Oracle view comment editor", () => {
  it("blocks unchanged edits, retains a declined edit, and closes after saving an explicit clear", async () => {
    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { root, app, button, onClose } = await mount(async () => original, save);
    try {
      const input = root.querySelector<HTMLTextAreaElement>("[data-view-comment-input]")!;
      expect(input.value).toBe("old");
      const escape = vi.fn();
      root.addEventListener("keydown", escape);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(escape).toHaveBeenCalledOnce();
      expect(button.disabled).toBe(true);
      input.value = "";
      input.dispatchEvent(new Event("input"));
      await nextTick();
      expect(root.querySelector("pre")?.textContent).toBe(`COMMENT ON TABLE "Demo"."Orders" IS ''`);
      button.click();
      button.click();
      await Promise.resolve();
      await nextTick();
      expect(save).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledWith(target, original, "");
      expect(onClose).not.toHaveBeenCalled();
      button.click();
      await Promise.resolve();
      await nextTick();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      app.unmount();
    }
  });
  it("does not offer a blank overwrite after a failed load", async () => {
    const save = vi.fn();
    const { root, app, button } = await mount(async () => {
      throw new Error("unavailable");
    }, save);
    try {
      expect(root.querySelector("[role=alert]")?.textContent).toBe("unavailable");
      expect(button.disabled).toBe(true);
      expect(root.querySelector("textarea")).toBeNull();
      button.click();
      expect(save).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });
});
