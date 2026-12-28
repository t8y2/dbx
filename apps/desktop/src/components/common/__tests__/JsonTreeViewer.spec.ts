// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import JsonTreeViewer from "../JsonTreeViewer.vue";

const host = document.createElement("div");
let app: ReturnType<typeof createApp>;

afterEach(() => {
  app?.unmount();
  host.remove();
  vi.restoreAllMocks();
});

function mountViewer(value: unknown, props: Record<string, unknown> = {}) {
  document.body.appendChild(host);
  app = createApp(JsonTreeViewer, { value, ...props });
  app.use(i18n);
  app.mount(host);
}

describe("JsonTreeViewer", () => {
  it("copies the whole value as formatted JSON", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mountViewer({ name: "alpha" });
    await nextTick();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.copyJson")}"]`)!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0].replaceAll("\r\n", "\n")).toBe('{\n  "name": "alpha"\n}');
  });

  it("disables expand all for values above the node ceiling", async () => {
    const big = { items: Array.from({ length: 20_001 }, (_, index) => index) };
    mountViewer(big);
    await nextTick();
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.jsonTreeExpandAll")}"]`)!;
    expect(button.disabled).toBe(true);
    expect(button.title).toContain("20000");
  });

  it("expands every branch for an ordinary document", async () => {
    mountViewer({ nested: { city: "Paris" }, tags: ["a", "b"] });
    await nextTick();
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.jsonTreeExpandAll")}"]`)!;
    expect(button.disabled).toBe(false);
    button.click();
    await nextTick();
    expect(host.querySelector('[data-json-path="/nested/city"]')).not.toBeNull();
  });

  it("offers node and key copy in the context menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    mountViewer({ nested: { city: "Paris" } });
    await nextTick();
    const row = host.querySelector('[data-json-path="/nested"]')!;
    row.querySelector(".json-tree-row")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 20 }));
    await nextTick();
    const labels = [...document.querySelectorAll("[data-dbx-context-menu] button")].map((button) => button.textContent?.trim());
    expect(labels).toEqual(expect.arrayContaining([i18n.global.t("grid.jsonTreeCopyNode"), i18n.global.t("grid.jsonTreeCopyKey")]));
    const copyKey = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.jsonTreeCopyKey"))!;
    copyKey.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("nested"));
  });

  it("edits a scalar value in place on double click", async () => {
    const edits: unknown[] = [];
    mountViewer(
      { name: "alpha", count: 2 },
      {
        editText: (node: { value: unknown }) => (typeof node.value === "string" ? JSON.stringify(node.value) : String(node.value)),
        canEdit: (_node: unknown, part: string) => part === "value",
        "onEdit-commit": (node: unknown, part: string, text: string) => edits.push({ node, part, text }),
      },
    );
    await nextTick();
    const value = host.querySelector('[data-json-path="/name"] .json-tree-string')!;
    value.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await nextTick();
    const input = host.querySelector<HTMLInputElement>("input[data-json-tree-editing]")!;
    expect(input).not.toBeNull();
    expect(input.value).toBe('"alpha"');
    input.value = '"omega"';
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await nextTick();
    expect(document.querySelector("[data-json-tree-editing]")).toBeNull();
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ part: "value", text: '"omega"' });
  });
});
