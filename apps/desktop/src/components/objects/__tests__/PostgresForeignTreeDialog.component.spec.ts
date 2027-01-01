// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp } from "vue";
import { supportsPostgresForeignTree } from "@/lib/database/postgresForeignTree";
import ForeignDialog from "../PostgresForeignTreeDialog.vue";
const query = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ executeQuery: query }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: async () => {} }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "div", DialogTitle: "h2", DialogContent: "div", DialogHeader: "header" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));

it("only offers the foreign catalog menu for native PostgreSQL profiles", () => {
  for (const driver_profile of [undefined, " postgres ", "polardb-postgres"]) expect(supportsPostgresForeignTree({ db_type: "postgres", driver_profile })).toBe(true);
  for (const driver_profile of ["cockroachdb", "redshift", "cloudberry"]) expect(supportsPostgresForeignTree({ db_type: "postgres", driver_profile })).toBe(false);
  expect(supportsPostgresForeignTree({ db_type: "mysql" })).toBe(false);
  expect(supportsPostgresForeignTree()).toBe(false);
});
it("surfaces catalog errors and refreshes without retaining old errors or truncation", async () => {
  query
    .mockResolvedValueOnce({ execution_error: true, error: { version: 1, code: "DB_QUERY_FAILED", detail: "no access to foreign catalog" } })
    .mockResolvedValueOnce({ rows: [["wrapper", "server", "sales", "orders"]], truncated: true })
    .mockResolvedValueOnce({ rows: [] });
  const host = document.createElement("div");
  const app = createApp(ForeignDialog, { target: { connectionId: "postgres", database: "sample" } });
  try {
    app.mount(host);
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("no access to foreign catalog"));
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("orders"));
    expect(host.textContent).toContain("sidebar.foreignLimit");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    host.querySelector("button")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("sidebar.noForeignTables"));
    expect(host.textContent).not.toContain("sidebar.foreignLimit");
  } finally {
    app.unmount();
  }
});
