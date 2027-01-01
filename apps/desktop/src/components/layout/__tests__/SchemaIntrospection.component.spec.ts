// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { describe, expect, it, vi } from "vitest";
import SchemaIntrospection from "../SchemaIntrospection.vue";
import { readIntrospectionScope } from "@/lib/metadata/schemaIntrospection";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), invalidate: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connectedIds: new Set(["c"]),
    invalidateCompletionCache: mocks.invalidate,
    schemaIntrospection: { status: () => ({ main: "APP" }), warm: mocks.refresh },
  }),
}));

describe("Schema introspection settings", () => {
  it("opens a sidebar target with the clicked schema selected", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const app = createApp(SchemaIntrospection, { id: "c", database: "db", engine: "postgres", schemas: ["APP", "REPORT", "OTHER"], standalone: true, selectedSchema: "REPORT" });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: { editor: { searchSchema: "Search" } } } }));
    try {
      app.mount(root);
      await vi.waitFor(() => expect(document.querySelectorAll("select")).toHaveLength(2));
      expect(document.querySelector("input")?.value).toBe("REPORT");
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Introspection level");
      expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("OTHER");
    } finally {
      app.unmount();
      root.remove();
    }
  });
  it("persists the chosen levels and triggers a refresh for this connection", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const app = createApp(SchemaIntrospection, { id: "c", database: "db", engine: "oracle", schemas: ["APP", "REPORT", "OTHER"] });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: { editor: { searchSchema: "Search" } } } }));
    try {
      app.mount(root);
      root.querySelector("button")!.click();
      await nextTick();
      await vi.waitFor(() => expect(document.querySelectorAll("select")).toHaveLength(3));
      const selects = document.querySelectorAll("select");
      expect(Array.from(selects, (s) => s.value)).toEqual(["2", "0", "0"]);
      const [never, automatic] = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      expect(never!.checked).toBe(true);
      expect(automatic!.checked).toBe(false);
      automatic!.click();
      await nextTick();
      const interval = document.querySelectorAll<HTMLInputElement>('input[type="number"]')[1]!;
      expect(interval.disabled).toBe(false);
      expect(interval.value).toBe("30");
      selects[1]!.value = "3";
      selects[1]!.dispatchEvent(new Event("change"));
      await nextTick();
      Array.from(document.querySelectorAll("button"))
        .find((b) => b.textContent.includes("Save and refresh"))!
        .click();
      expect(readIntrospectionScope("c", "db")).toEqual({ main: 2, extra: [["REPORT", 3]], ttlMinutes: 0, autoMinutes: 30 });
      expect(mocks.invalidate).toHaveBeenCalledWith("c", "db");
      expect(mocks.refresh).toHaveBeenCalledWith("c", "db", true);
    } finally {
      app.unmount();
      root.remove();
      localStorage.clear();
    }
  });
});
