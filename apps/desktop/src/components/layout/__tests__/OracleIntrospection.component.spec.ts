// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { describe, expect, it, vi } from "vitest";
import OracleIntrospection from "../OracleIntrospection.vue";
import { readOracleScope } from "@/lib/metadata/oracleIntrospection";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), invalidate: vi.fn() }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connectedIds: new Set(["c"]),
    invalidateCompletionCache: mocks.invalidate,
    oracleIntrospection: { status: () => ({ main: "APP" }), warm: mocks.refresh },
  }),
}));

describe("Oracle introspection settings", () => {
  it("persists the chosen levels and triggers a refresh for this connection", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const app = createApp(OracleIntrospection, { id: "c", database: "db", schemas: ["APP", "REPORT", "OTHER"] });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en: { editor: { searchSchema: "Search" } } } }));
    try {
      app.mount(root);
      root.querySelector("button")!.click();
      await nextTick();
      await vi.waitFor(() => expect(document.querySelectorAll("select")).toHaveLength(3));
      const selects = document.querySelectorAll("select");
      expect(Array.from(selects, (s) => s.value)).toEqual(["2", "0", "0"]);
      selects[1]!.value = "3";
      selects[1]!.dispatchEvent(new Event("change"));
      await nextTick();
      Array.from(document.querySelectorAll("button"))
        .find((b) => b.textContent.includes("Save and refresh"))!
        .click();
      expect(readOracleScope("c", "db")).toEqual({ main: 2, extra: [["REPORT", 3]] });
      expect(mocks.invalidate).toHaveBeenCalledWith("c", "db");
      expect(mocks.refresh).toHaveBeenCalledWith("c", "db");
    } finally {
      app.unmount();
      root.remove();
      localStorage.clear();
    }
  });
});
