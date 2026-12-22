// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import type { TreeNode } from "@/types/database";
import SqlServerSecurityDetailsDialog from "../SqlServerSecurityDetailsDialog.vue";

const getSqlServerSecurityDetail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ getSqlServerSecurityDetail }));
vi.mock("@/components/editor/SqlPreviewPanel.vue", async () => {
  const { h } = await import("vue");
  return { default: { props: ["sql"], render: (self: { sql: string }) => h("pre", self.sql) } };
});
vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const slot = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  return { Dialog: slot, DialogContent: slot, DialogFooter: slot, DialogHeader: slot, DialogTitle: slot };
});

const i18n = createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false });

let app: App | undefined;

async function open(node: Partial<TreeNode>): Promise<HTMLElement> {
  const host = document.createElement("div");
  const dialog = ref<{ show(): Promise<void> } | null>(null);
  const target = { id: "n", type: "sqlserver-security-item", connectionId: "c", label: "x", ...node } as TreeNode;
  app = createApp({ render: () => h(SqlServerSecurityDetailsDialog, { ref: dialog, node: target }) });
  app.use(i18n);
  app.mount(host);
  await dialog.value!.show();
  await nextTick();
  return host;
}

describe("SqlServerSecurityDetailsDialog", () => {
  beforeEach(() => {
    getSqlServerSecurityDetail.mockReset();
  });
  afterEach(() => app?.unmount());

  it("shows properties, members and the script", async () => {
    getSqlServerSecurityDetail.mockResolvedValue({
      kind: "database_roles",
      name: "app_role",
      properties: [
        { key: "owner", value: "dbo" },
        { key: "built_in", value: false },
      ],
      members: ["alice"],
      member_of: [],
      ddl: "CREATE ROLE [app_role];",
    });
    const host = await open({ label: "app_role", database: "app", sqlServerSecurityKind: "database_roles" });
    expect(getSqlServerSecurityDetail).toHaveBeenCalledWith("c", "database_roles", "app_role", "app");
    expect(host.textContent).toContain("dbo");
    expect(host.textContent).toContain("sqlServerSecurity.no");
    expect(host.querySelector('[data-list="members"]')!.textContent).toContain("alice");
    expect(host.querySelector("pre")!.textContent).toBe("CREATE ROLE [app_role];");
  });

  it("explains that public has implicit members", async () => {
    getSqlServerSecurityDetail.mockResolvedValue({ kind: "server_roles", name: "public", properties: [], members: [], member_of: [], ddl: "--" });
    const host = await open({ label: "public", sqlServerSecurityKind: "server_roles" });
    expect(host.querySelector('[data-list="members"]')!.textContent).toContain("sqlServerSecurity.publicMembers");
  });

  it("shows a failed request in the dialog", async () => {
    getSqlServerSecurityDetail.mockRejectedValue(new Error("no longer exists"));
    const host = await open({ sqlServerSecurityKind: "logins" });
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("no longer exists");
    expect(host.querySelector("pre")).toBeNull();
  });
});
