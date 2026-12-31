// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { expect, it, vi } from "vitest";
import Db2SequenceDialog from "../Db2SequenceDialog.vue";

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ executeQuery }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogContent: "div", DialogHeader: "div", DialogTitle: "h1", DialogDescription: "p", DialogFooter: "footer" }));
vi.mock("@/components/ui/searchable-select", () => ({ SearchableSelect: "select" }));

it.each([
  [{ rows: [] }, "common.noResults", false],
  [{ rows: [["ignored"]], truncated: true }, "objectDependencies.partial", true],
  [{ rows: [], has_more: true }, "objectDependencies.partial", true],
  [{ rows: [["ignored"]], execution_error: true, error: "SQL0551N" }, "SQL0551N", true],
] as const)("handles metadata result %j", async (result, message, alert) => {
  executeQuery.mockResolvedValue(result);
  const host = document.createElement("div");
  const app = createApp(() => h(Db2SequenceDialog, { target: { connectionId: "c", database: "db", schema: "A" } }));
  app.mount(host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain(message));
    expect(!!host.querySelector('[role="alert"]')).toBe(alert);
    expect(host.querySelector("pre")).toBeNull();
  } finally {
    app.unmount();
  }
});
