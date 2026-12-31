// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DamengDumpDialog from "../DamengDumpDialog.vue";
import OracleDatapumpDialog from "../OracleDatapumpDialog.vue";

const { send, guard } = vi.hoisted(() => ({ send: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: guard }));
vi.mock("@/lib/backend/api", () => ({
  resolveDamengDumpTool: async () => "test",
  listOracleDatapumpDirectories: async () => [{ name: "DATA_PUMP_DIR" }],
  startDamengDump: send,
  startOracleDatapump: send,
}));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => undefined, ensureConnected: async () => {} }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { damengClientBinDir: "/opt/dmdbms/bin" } }) }));

it.each(["dameng", "oracle"] as const)("submits only selected %s tables for export and confirmed import", async (driver) => {
  const tables = ["SALES.ORDERS", "SALES.ITEMS"];
  const oracle = driver === "oracle";
  const labels = oracle ? en.oracleDatapump : en.damengDump;
  for (const mode of ["export", "import"] as const) {
    send.mockReset().mockResolvedValue(null);
    guard.mockReset().mockResolvedValueOnce(false).mockResolvedValue(true);
    const app = createApp({ render: () => h(oracle ? OracleDatapumpDialog : DamengDumpDialog, { open: true, connectionId: "c1", database: "SALES", mode, selectedTables: tables }) });
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
    app.mount(document.createElement("div"));
    try {
      await vi.waitFor(() => expect([...document.querySelectorAll("input")].some((field) => field.value === tables.join(","))).toBe(true));
      if (!oracle) {
        const input = document.querySelector<HTMLInputElement>(`input[placeholder="${en.damengDump.filePlaceholder}"]`)!;
        input.value = "/tmp/sales.dmp";
        input.dispatchEvent(new Event("input"));
        const options = document.querySelector<HTMLTextAreaElement>("#dameng-export-options");
        if (mode === "export") {
          options!.value = "ROWS=N";
          options!.dispatchEvent(new Event("input"));
        } else {
          expect(options).toBeNull();
        }
        await nextTick();
      }
      const start = await vi.waitFor(() => {
        const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === (mode === "export" ? labels.startExport : labels.startImport));
        expect(button?.disabled).toBe(false);
        return button!;
      });
      if (mode === "import") {
        start.click();
        await vi.waitFor(() => expect(guard).toHaveBeenCalledWith(expect.objectContaining({ database: "SALES", reviewText: expect.stringContaining(tables.join(",")) })));
        expect(send).not.toHaveBeenCalled();
        await nextTick();
      }
      start.click();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      if (!oracle && mode === "export") expect(send.mock.calls[0]![0].exportOptions).toBe("ROWS=N");
      else expect(send.mock.calls[0]![0]).not.toHaveProperty("exportOptions");
      expect(send.mock.calls[0]![0]).toMatchObject({ connectionId: "c1", kind: mode, schemas: [], tables, ...(oracle ? { mode: "table" } : { remapSchema: null }) });
    } finally {
      app.unmount();
    }
  }
});

it.each([
  { selection: ["SALES.ORDERS"], source: "SALES", destination: "ARCHIVE", readOnly: true },
  { selection: undefined, source: "OLD_SALES", destination: "ARCHIVE", readOnly: false },
])("uses the effective Dameng remap for confirmation and import ($source)", async ({ selection, source, destination, readOnly }) => {
  send.mockReset().mockResolvedValue(null);
  let confirm = () => {};
  guard.mockReset().mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        confirm = () => resolve(true);
      }),
  );
  const app = createApp({ render: () => h(DamengDumpDialog, { open: true, connectionId: "c1", database: "SALES", mode: "import", selectedTables: selection }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  try {
    const fill = (placeholder: string, value: string) => {
      const input = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event("input"));
    };
    await vi.waitFor(() => expect(document.querySelector(`input[placeholder="${en.damengDump.remapFromPlaceholder}"]`)).toBeTruthy());
    const sourceInput = document.querySelector<HTMLInputElement>(`input[placeholder="${en.damengDump.remapFromPlaceholder}"]`)!;
    expect(sourceInput.readOnly).toBe(readOnly);
    if (readOnly) expect(sourceInput.value).toBe(source);
    else fill(en.damengDump.remapFromPlaceholder, source);
    fill(en.damengDump.filePlaceholder, "/tmp/sales.dmp");
    fill(en.damengDump.remapToPlaceholder, destination);

    const start = await vi.waitFor(() => {
      const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === en.damengDump.startImport);
      expect(button?.disabled).toBe(false);
      return button!;
    });
    start.click();

    await vi.waitFor(() => expect(guard).toHaveBeenCalledWith(expect.objectContaining({ database: destination, reviewText: expect.stringContaining(`REMAP_SCHEMA=${source}:${destination}`) })));
    expect(send).not.toHaveBeenCalled();
    fill(en.damengDump.remapToPlaceholder, "PENDING_EDIT");
    confirm();

    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0]![0]).toMatchObject({ schemas: selection ? [] : ["SALES"], tables: selection ?? [], remapSchema: [source, destination] });
  } finally {
    app.unmount();
  }
});
