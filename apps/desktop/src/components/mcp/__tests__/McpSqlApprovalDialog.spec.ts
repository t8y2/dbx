// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]) => {}),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => mocks.invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, callback);
    return () => mocks.listeners.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: vi.fn(async () => {}) }) }));
vi.mock("@lucide/vue", () => ({ ShieldAlert: { render: () => null } }));
vi.mock("@/components/ui/button", () => ({
  Button: defineComponent({
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h("button", attrs, slots.default?.());
    },
  }),
}));
vi.mock("@/components/ui/dialog", () => {
  const passthrough = (slotName: string) =>
    defineComponent({
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h("div", { "data-slot": slotName, ...attrs }, slots.default?.());
      },
    });
  return {
    Dialog: passthrough("dialog"),
    DialogContent: passthrough("dialog-content"),
    DialogHeader: passthrough("dialog-header"),
    DialogTitle: passthrough("dialog-title"),
    DialogFooter: passthrough("dialog-footer"),
  };
});

import McpSqlApprovalDialog from "../McpSqlApprovalDialog.vue";

let app: App | undefined;

async function mountDialog() {
  app = createApp(() => h(McpSqlApprovalDialog));
  app.mount(document.body.appendChild(document.createElement("div")));
  await Promise.resolve();
  await nextTick();
}

function emitSqlApproval(id: string, patch: Partial<{ connection_name: string; database: string; sql: string; allow_timed: boolean }> = {}) {
  const payload = { allow_timed: false, id, connection_name: "prod", database: "app", sql: `ALTER TABLE t_${id} ADD COLUMN c int`, ...patch };
  mocks.listeners.get("mcp-sql-approval")?.({ payload });
}

function approvalCalls() {
  return mocks.invoke.mock.calls.map((call) => call[1] as { id: string; decision: string });
}

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockClear();
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
});

describe("McpSqlApprovalDialog batch approvals", () => {
  it("allows this database for 10 minutes and auto-approves later requests in the same scope", async () => {
    await mountDialog();
    emitSqlApproval("a");
    await nextTick();
    expect(document.querySelector("[data-mcp-approval-allow-ten-minutes]")).toBeTruthy();

    document.querySelector<HTMLButtonElement>("[data-mcp-approval-allow-ten-minutes]")!.click();
    await nextTick();
    expect(approvalCalls()).toEqual([{ id: "a", decision: "once" }]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();

    emitSqlApproval("b");
    await nextTick();
    expect(approvalCalls()).toEqual([
      { id: "a", decision: "once" },
      { id: "b", decision: "once" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();

    emitSqlApproval("c", { database: "other" });
    await nextTick();
    expect(document.querySelector("[data-mcp-approval]")).toBeTruthy();
    expect(approvalCalls()).toHaveLength(2);
  });

  it("lists concurrently pending statements and lets the operator decide them one by one", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitSqlApproval("b");
    await nextTick();

    expect(document.querySelector("[data-mcp-sql-batch]")).toBeTruthy();
    expect(document.querySelectorAll("[data-mcp-sql-batch-item]")).toHaveLength(2);

    document.querySelectorAll<HTMLButtonElement>("[data-mcp-sql-batch-deny]")[0]!.click();
    await nextTick();
    expect(approvalCalls()).toEqual([{ id: "a", decision: "deny" }]);
    expect(document.querySelector("[data-mcp-sql-batch]")).toBeNull();
    expect(document.querySelector("[data-mcp-approval]")).toBeTruthy();

    document.querySelectorAll<HTMLButtonElement>("[data-mcp-approval-allow-once]")[0]!.click();
    await nextTick();
    expect(approvalCalls()).toEqual([
      { id: "a", decision: "deny" },
      { id: "b", decision: "once" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();
  });

  it("approves or denies every pending statement from the batch footer", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitSqlApproval("b");
    await nextTick();

    document.querySelector<HTMLButtonElement>("[data-mcp-sql-batch-allow-all]")!.click();
    await nextTick();
    expect(approvalCalls()).toEqual([
      { id: "a", decision: "once" },
      { id: "b", decision: "once" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();

    emitSqlApproval("c");
    emitSqlApproval("d");
    await nextTick();
    document.querySelector<HTMLButtonElement>("[data-mcp-sql-batch-deny-all]")!.click();
    await nextTick();
    expect(approvalCalls().slice(2)).toEqual([
      { id: "c", decision: "deny" },
      { id: "d", decision: "deny" },
    ]);
  });

  it("approves the pending batch and remembers the scope for 10 minutes", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitSqlApproval("b");
    await nextTick();

    document.querySelector<HTMLButtonElement>("[data-mcp-sql-batch-allow-ten-minutes]")!.click();
    await nextTick();
    expect(approvalCalls()).toEqual([
      { id: "a", decision: "once" },
      { id: "b", decision: "once" },
    ]);

    emitSqlApproval("c");
    await nextTick();
    expect(approvalCalls()).toEqual([
      { id: "a", decision: "once" },
      { id: "b", decision: "once" },
      { id: "c", decision: "once" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();
  });
});
