// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import LocalDdlDiagramDialog from "../LocalDdlDiagramDialog.vue";

vi.mock("@vue-flow/core", async (original) => ({
  ...(await original<typeof import("@vue-flow/core")>()),
  VueFlow: { props: ["nodes", "edges"], template: '<output>{{ nodes.map(n => n.id).join(",") }} / {{ edges.length }}</output>' },
}));

it("opens a local SQL file with no backend calls, preserves the last good diagram on failure and clears it on dialect change", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  const app = createApp({ render: () => h(LocalDdlDiagramDialog, { open: true }) })
    .use(createPinia())
    .use(i18n);
  const root = document.createElement("div");
  document.body.appendChild(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
    fetch.mockRestore();
  });
  app.mount(root);
  await vi.waitFor(() => expect(document.querySelector('input[type="file"]')).toBeTruthy());
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  function select(file: File) {
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  select(new File(["CREATE TABLE a (id INT PRIMARY KEY); CREATE TABLE b (x INT REFERENCES a(id)); SELECT 1;"], "demo.sql"));
  await vi.waitFor(() => expect(document.querySelector("output")?.textContent).toBe("a,b / 1"));
  expect(document.body.textContent).toContain(i18n.global.t("diagram.localSkipped", { count: 1 }));
  const bad = new File([""], "bad.sql");
  vi.spyOn(bad, "arrayBuffer").mockRejectedValue(new Error("unreadable"));
  select(bad);
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy());
  expect(document.querySelector("output")?.textContent).toBe("a,b / 1");
  expect(document.body.textContent).toContain("demo.sql");
  const dialect = document.querySelector("select")!;
  dialect.value = "postgres";
  dialect.dispatchEvent(new Event("change", { bubbles: true }));
  await nextTick();
  expect(document.querySelector("output")).toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
