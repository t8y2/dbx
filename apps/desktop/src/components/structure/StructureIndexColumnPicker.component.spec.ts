// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import StructureIndexColumnPicker from "./StructureIndexColumnPicker.vue";

vi.mock("@/components/ui/popover", () => ({ Popover: "div", PopoverContent: "div", PopoverTrigger: "div" }));

it("renders prefix lengths on selected text keys, emits edits without toggling the column and supports clearing", () => {
  const onPrefix = vi.fn();
  const onToggle = vi.fn();
  const root = document.createElement("div");
  const app = createApp(() =>
    h(StructureIndexColumnPicker, {
      selected: ["id", "body"],
      directions: ["ASC", "DESC"],
      prefixLengths: [null, 32],
      editablePrefix: true,
      prefixCharset: () => "utf8mb4",
      prefixByteLimit: 767,
      options: [
        { name: "id", dataType: "bigint" },
        { name: "body", dataType: "text" },
        { name: "slug", dataType: "varchar(16)" },
      ],
      placeholder: "Columns",
      onPrefix,
      onToggle,
    }),
  );
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false })).mount(root);
  try {
    expect(root.querySelector("[data-index-column-trigger]")?.textContent).toContain("id, body(32) DESC");
    expect(root.querySelectorAll("[data-index-key-prefix]")).toHaveLength(1);
    const field = root.querySelector<HTMLInputElement>('[data-index-key-prefix="body"]')!;
    expect(field.value).toBe("32");
    expect(field.max).toBe("191");
    field.value = "24";
    field.dispatchEvent(new Event("input"));
    expect(onPrefix).toHaveBeenCalledWith("body", 24);
    field.value = "";
    field.dispatchEvent(new Event("input"));
    expect(onPrefix).toHaveBeenLastCalledWith("body", null);
    expect(onToggle).not.toHaveBeenCalled();
  } finally {
    app.unmount();
  }
});
