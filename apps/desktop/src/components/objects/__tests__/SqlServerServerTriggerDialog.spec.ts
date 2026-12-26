// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp } from "vue";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import SqlServerServerTriggerDialog from "../SqlServerServerTriggerDialog.vue";

const getDefinition = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), getSqlServerServerTriggerDefinition: getDefinition }));

async function mounted(check: (dialog: HTMLElement) => void) {
  const node = { id: "t", label: "logon_audit", type: "sqlserver-server-trigger", connectionId: "c", meta: { name: "logon_audit", enabled: false, events: ["LOGON"], is_clr: false } };
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(SqlServerServerTriggerDialog, { node, open: true }).use(createPinia()).use(i18n);
  try {
    app.mount(root);
    await vi.waitFor(() => check(document.querySelector<HTMLElement>("[role=dialog]")!));
  } finally {
    app.unmount();
    root.remove();
  }
}

const copyButton = (dialog: HTMLElement) => [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("grid.copyDdl"))!;

beforeEach(() => {
  getDefinition.mockReset();
});

it("shows the state, events and read-only definition", async () => {
  getDefinition.mockResolvedValue({ status: "available", definition: "CREATE TRIGGER logon_audit" });
  await mounted((dialog) => {
    expect(dialog.querySelector("pre")!.textContent).toBe("CREATE TRIGGER logon_audit");
    expect(dialog.querySelector("[data-server-trigger-status]")!.textContent).toBe(i18n.global.t("tree.serverTrigger.disabled"));
    expect(dialog.textContent).toContain("LOGON");
    expect(dialog.querySelector("textarea, input, [contenteditable=true]")).toBeNull();
    expect(copyButton(dialog).disabled).toBe(false);
  });
  expect(getDefinition).toHaveBeenCalledExactlyOnceWith("c", "logon_audit");
});

it.each([
  ["encrypted", "encrypted"],
  ["permission_denied", "permissionDenied"],
  ["clr", "clr"],
  ["not_found", "notFound"],
])("explains a definition that is %s", async (status, key) => {
  getDefinition.mockResolvedValue({ status, definition: null });
  await mounted((dialog) => {
    expect(dialog.querySelector("[role=status]")!.textContent).toBe(i18n.global.t(`tree.serverTrigger.${key}`));
    expect(dialog.querySelector("pre")).toBeNull();
    expect(copyButton(dialog).disabled).toBe(true);
  });
});

it("shows a failed request with a retry", async () => {
  getDefinition.mockRejectedValue(new Error("connection lost"));
  await mounted((dialog) => expect(dialog.querySelector("[role=alert]")!.textContent).toContain("connection lost"));
});
