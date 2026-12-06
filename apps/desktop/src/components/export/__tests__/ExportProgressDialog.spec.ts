// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";

vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = defineComponent({
    setup(_props, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return { Dialog: passthrough, DialogContent: passthrough, DialogHeader: passthrough, DialogTitle: passthrough, DialogFooter: passthrough };
});

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      setup(_props, { slots }) {
        return () => h("button", slots.default?.());
      },
    }),
  };
});

import ExportProgressDialog from "@/components/export/ExportProgressDialog.vue";

const mountedApps: App[] = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

async function mountDialog(props: Record<string, unknown>) {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(
    defineComponent({
      setup() {
        return () => h(ExportProgressDialog, props);
      },
    }),
  );
  mountedApps.push(app);
  app.use(i18n);
  app.mount(container);
  await nextTick();
}

const baseProps = {
  open: true,
  title: "Export Table Data",
  tableName: "Query Result",
  format: "sql",
  rowsExported: 10,
  totalRows: 10,
  status: "Done",
  errorMessage: null,
};

describe("ExportProgressDialog display name", () => {
  it("shows the real saved file name instead of the synthetic table label", async () => {
    i18n.global.locale.value = "en";
    await mountDialog({ ...baseProps, filePath: "C:\\exports\\自定义.sql" });

    expect(document.body.textContent).toContain("自定义.sql");
    expect(document.body.textContent).not.toContain("Query Result (.sql)");
    const titleHolder = [...document.body.querySelectorAll("[title]")].find((el) => el.getAttribute("title") === "C:\\exports\\自定义.sql");
    expect(titleHolder).toBeTruthy();
  });

  it("falls back to the table label when no file path is available", async () => {
    i18n.global.locale.value = "en";
    await mountDialog({ ...baseProps, tableName: "audit_log", format: "csv", filePath: null });

    expect(document.body.textContent).toContain("audit_log (.csv)");
  });
});

describe("ExportProgressDialog query timeout action", () => {
  it("explains snapshot preparation and keeps cancellation available", async () => {
    i18n.global.locale.value = "en";
    const onCancel = vi.fn();
    await mountDialog({ ...baseProps, status: "PreparingSnapshot", totalRows: 20000, onCancel });
    expect(document.body.textContent).toContain("Preparing a consistent export snapshot");
    expect(document.body.textContent).toContain("temporary disk space");
    const cancel = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Cancel");
    expect(cancel).toBeTruthy();
    cancel!.click();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("offers connection settings for a query timeout", async () => {
    i18n.global.locale.value = "en";
    const onChangeQueryTimeout = vi.fn();
    await mountDialog({
      ...baseProps,
      status: "Error",
      errorMessage: "Agent RPC error (-1): dm.jdbc.driver.DMException: 请求执行超时",
      connectionId: "dm-1",
      onChangeQueryTimeout,
    });

    const button = [...document.body.querySelectorAll("button")].find((element) => element.textContent?.includes("Change query timeout"));
    expect(button).toBeTruthy();
    button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onChangeQueryTimeout).toHaveBeenCalledOnce();
  });

  it("does not offer timeout settings for unrelated export errors", async () => {
    i18n.global.locale.value = "en";
    await mountDialog({ ...baseProps, status: "Error", errorMessage: "Permission denied", connectionId: "dm-1" });

    expect(document.body.textContent).not.toContain("Change query timeout");
  });
});

describe("ExportProgressDialog queued states", () => {
  it("lets the user cancel or minimize a waiting export without showing active progress", async () => {
    i18n.global.locale.value = "en";
    const onCancel = vi.fn();
    const onMinimize = vi.fn();
    await mountDialog({ ...baseProps, status: "Queued", startedAt: undefined, canMinimize: true, onCancel, onMinimize });
    expect(document.body.textContent).toContain("Queued");
    expect(document.body.textContent).not.toContain("Elapsed:");
    expect(document.body.querySelector(".export-progress-indeterminate")).toBeNull();
    const buttons = [...document.body.querySelectorAll("button")];
    buttons.find((button) => button.textContent?.trim() === "Cancel")?.click();
    buttons.find((button) => button.textContent?.trim() === i18n.global.t("exportProgress.minimize"))?.click();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onMinimize).toHaveBeenCalledOnce();
  });

  it("keeps an unknown export distinct from completion and allows closing its view", async () => {
    i18n.global.locale.value = "en";
    const onOpenChange = vi.fn();
    await mountDialog({ ...baseProps, status: "Unknown", "onUpdate:open": onOpenChange });
    expect(document.body.textContent).toContain("Export status unknown; the queue is blocked");
    expect(document.body.textContent).not.toContain("Export completed!");
    const close = [...document.body.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Close");
    expect(close).toBeTruthy();
    close?.click();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows the custom running message while waiting for the first row and switches to fetching once rows stream", async () => {
    i18n.global.locale.value = "en";
    await mountDialog({
      ...baseProps,
      title: "Exporting Query Result",
      status: "Running",
      rowsExported: 0,
      totalRows: null,
      runningMessage: "Re-executing query and waiting for database results...",
    });
    expect(document.body.textContent).toContain("Exporting Query Result");
    expect(document.body.textContent).toContain("Re-executing query and waiting for database results...");
    expect(document.body.textContent).not.toContain("Fetching data from database...");

    document.body.innerHTML = "";
    await mountDialog({
      ...baseProps,
      title: "Exporting Query Result",
      status: "Running",
      rowsExported: 25,
      totalRows: 917,
      runningMessage: "Re-executing query and waiting for database results...",
    });
    expect(document.body.textContent).toContain("Fetching data from database...");
    expect(document.body.textContent).not.toContain("Re-executing query and waiting for database results...");
  });
});
