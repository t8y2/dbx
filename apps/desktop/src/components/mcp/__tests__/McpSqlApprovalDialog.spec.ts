// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, onMounted, onUnmounted, type App } from "vue";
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
  // Esc and the close button both reach the dialog as update:open(false).
  // This stub fires that same event so the spec covers the handler the
  // component actually uses, without mounting reka-ui.
  const Dialog = defineComponent({
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      const dismiss = () => {
        const handler = (attrs as Record<string, unknown>)["onUpdate:open"];
        if (typeof handler === "function") handler(false);
      };
      const onKey = (event: KeyboardEvent) => {
        if (event.key === "Escape") dismiss();
      };
      onMounted(() => document.addEventListener("keydown", onKey));
      onUnmounted(() => document.removeEventListener("keydown", onKey));
      return () =>
        h("div", { "data-slot": "dialog" }, [
          h("button", { type: "button", "data-mcp-approval-dismiss": "true", onClick: dismiss }),
          slots.default?.(),
        ]);
    },
  });
  const passthrough = (slotName: string) =>
    defineComponent({
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h("div", { "data-slot": slotName, ...attrs }, slots.default?.());
      },
    });
  return {
    Dialog,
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

function emitToolApproval(id: string) {
  mocks.listeners.get("mcp-tool-approval")?.({
    payload: {
      id,
      kind: "plugin_tool",
      tool: "drop_table",
      plugin: "demo",
      connection_name: "prod",
      database: "app",
      detail: `payload ${id}`,
    },
  });
}

function approvalCalls() {
  return mocks.invoke.mock.calls.map((call) => call[1] as { id: string; decision: string });
}

function pressEscape() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async () => {});
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
});

describe("McpSqlApprovalDialog batch approvals", () => {
  it("lists concurrently pending statements and lets the operator decide them one by one", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitSqlApproval("b");
    await nextTick();

    expect(document.querySelector("[data-mcp-sql-batch]")).toBeTruthy();
    expect(document.querySelectorAll("[data-mcp-sql-batch-item]")).toHaveLength(2);
    expect(document.querySelector("[data-mcp-approval-allow-ten-minutes]")).toBeNull();
    expect(document.querySelector("[data-mcp-sql-batch-allow-ten-minutes]")).toBeNull();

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

  it("does not auto-approve a later statement, including one stored under the removed 10-minute consent", async () => {
    localStorage.setItem("dbx.mcp-sql-approval.auto-approve", JSON.stringify([{ scope: "prod\u0000app", until: Date.now() + 10 * 60 * 1000 }]));
    await mountDialog();
    emitSqlApproval("a");
    await nextTick();

    expect(document.querySelector("[data-mcp-approval]")).toBeTruthy();
    expect(document.querySelector("[data-mcp-approval-allow-ten-minutes]")).toBeNull();
    expect(approvalCalls()).toEqual([]);

    emitSqlApproval("b");
    await nextTick();
    expect(document.querySelectorAll("[data-mcp-sql-batch-item]")).toHaveLength(2);
    expect(approvalCalls()).toEqual([]);

    document.querySelector<HTMLButtonElement>("[data-mcp-sql-batch-allow-all]")!.click();
    await nextTick();
    emitSqlApproval("c");
    await nextTick();
    expect(approvalCalls()).toEqual([
      { id: "a", decision: "once" },
      { id: "b", decision: "once" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeTruthy();
    expect(document.querySelector("[data-mcp-sql-batch]")).toBeNull();
  });

  it("approves only the statements already on screen when Allow all is clicked", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitSqlApproval("b");
    await nextTick();

    mocks.invoke.mockImplementation(async (_command, args) => {
      const id = (args as { id?: string }).id;
      if (id === "a") emitSqlApproval("late");
    });

    document.querySelector<HTMLButtonElement>("[data-mcp-sql-batch-allow-all]")!.click();
    await nextTick();
    await Promise.resolve();

    expect(approvalCalls()).toEqual([
      { id: "a", decision: "once" },
      { id: "b", decision: "once" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeTruthy();
    expect(document.querySelector("[data-mcp-sql-batch]")).toBeNull();
    expect(document.body.textContent).toContain("ALTER TABLE t_late");
  });

  it("denies every queued request when the batch is closed with Esc", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitSqlApproval("b");
    await nextTick();

    pressEscape();
    await nextTick();

    expect(approvalCalls()).toEqual([
      { id: "a", decision: "deny" },
      { id: "b", decision: "deny" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();
    expect(approvalCalls().some((call) => call.decision !== "deny")).toBe(false);
  });

  it("denies a hidden tool approval as well when a mixed batch is closed", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitToolApproval("tool");
    emitSqlApproval("b");
    await nextTick();

    expect(document.querySelector("[data-mcp-sql-batch]")).toBeTruthy();
    expect(document.querySelector("[data-mcp-approval-tool]")).toBeNull();
    expect(document.querySelectorAll("[data-mcp-sql-batch-item]")).toHaveLength(2);

    document.querySelector<HTMLButtonElement>("[data-mcp-approval-dismiss]")!.click();
    await nextTick();

    expect(approvalCalls()).toEqual([
      { id: "a", decision: "deny" },
      { id: "tool", decision: "deny" },
      { id: "b", decision: "deny" },
    ]);
    expect(document.querySelector("[data-mcp-approval]")).toBeNull();
    expect(document.querySelector("[data-mcp-approval-tool]")).toBeNull();
  });

  it("still denies only the visible request when a single SQL prompt is closed", async () => {
    await mountDialog();
    emitSqlApproval("a");
    emitToolApproval("tool");
    await nextTick();

    expect(document.querySelector("[data-mcp-sql-batch]")).toBeNull();
    pressEscape();
    await nextTick();

    expect(approvalCalls()).toEqual([{ id: "a", decision: "deny" }]);
    expect(document.querySelector("[data-mcp-approval-tool]")).toBeTruthy();
  });
});
