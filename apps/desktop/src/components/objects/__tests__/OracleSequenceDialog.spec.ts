// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { beforeEach, expect, it, vi } from "vitest";
import OracleSequenceDialog from "../OracleSequenceDialog.vue";

const executeQuery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ executeQuery }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", () => {
  const stub = { template: "<div><slot /></div>" };
  return { Dialog: stub, DialogContent: stub, DialogHeader: stub, DialogDescription: stub, DialogTitle: stub };
});

beforeEach(() => {
  executeQuery.mockReset();
});

it("reads the exact Oracle sequence without consuming a value or losing precision", async () => {
  executeQuery.mockResolvedValueOnce({ rows: [["9007199254740993", "-100", "999999999999999999999999999", "-5", "20", "N"]] });
  const host = document.createElement("div");
  const app = createApp(OracleSequenceDialog, { target: { connectionId: "c", database: "d", schema: "User's", name: " Sq' " } });
  try {
    app.mount(host);
    await vi.waitFor(() => expect(host.textContent).toContain("9007199254740993"));
    await nextTick();
    expect([...host.querySelectorAll("dd")].map((d) => d.textContent)).toEqual(["9007199254740993", "-100", "999999999999999999999999999", "-5", "20", "N"]);
    expect(executeQuery).toHaveBeenCalledOnce();
    const sql = executeQuery.mock.calls[0]![2] as string;
    expect(sql).toContain("SEQUENCE_OWNER = 'User''s' AND SEQUENCE_NAME = ' Sq'' '");
    expect(sql).not.toMatch(/nextval|currval/i);
  } finally {
    app.unmount();
  }
});

it.each([
  { rows: [], error: "postgresSequence.errors.missingSequence" },
  { rows: [["ORA-00942"]], error: "ORA-00942" },
])("reports $error and never shows partial state", async ({ rows, error }) => {
  executeQuery.mockResolvedValueOnce({ rows, execution_error: rows.length > 0 });
  const host = document.createElement("div");
  const app = createApp(OracleSequenceDialog, { target: { connectionId: "c", database: "d", schema: "A", name: "S" } });
  try {
    app.mount(host);
    await vi.waitFor(() => expect(host.querySelector("[role=alert]")?.textContent).toContain(error));
    expect(host.querySelector("dd")).toBeNull();
  } finally {
    app.unmount();
  }
});
