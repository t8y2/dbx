// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, shallowRef, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptySessionDiagnostics, type SessionDiagnosticsSnapshot } from "@/lib/database/sessionDiagnostics";
import type { ConnectionConfig } from "@/types/database";
import type { ProcessRow } from "@/lib/database/processListDrivers";
import SessionDiagnostics from "../SessionDiagnostics.vue";

const mocks = vi.hoisted(() => ({
  bindSamples: null as ReturnType<typeof shallowRef<unknown>> | null,
  snapshot: null as ReturnType<typeof shallowRef<SessionDiagnosticsSnapshot>> | null,
  busy: null as ReturnType<typeof ref<boolean>> | null,
  error: null as ReturnType<typeof ref<string>> | null,
  cleanupFailed: null as ReturnType<typeof ref<boolean>> | null,
  selection: null as ReturnType<typeof shallowRef<Record<string, string | undefined>>> | null,
  refresh: vi.fn(async () => {}),
  loadBindSamples: vi.fn(),
  diagnoseLatestSql: vi.fn(async () => {}),
  stop: vi.fn(),
}));

vi.mock("@/composables/useSessionDiagnostics", async () => {
  const { ref: createRef, shallowRef: createShallowRef } = await import("vue");
  mocks.bindSamples = createShallowRef();
  mocks.snapshot = createShallowRef(emptySessionDiagnostics("oracle"));
  mocks.busy = createRef(false);
  mocks.error = createRef("");
  mocks.cleanupFailed = createRef(false);
  mocks.selection = createShallowRef({});
  return {
    useSessionDiagnostics: () => ({
      snapshot: mocks.snapshot,
      busy: mocks.busy,
      error: mocks.error,
      cleanupFailed: mocks.cleanupFailed,
      selection: mocks.selection,
      refresh: mocks.refresh,
      diagnoseLatestSql: mocks.diagnoseLatestSql,
      bindSamples: mocks.bindSamples,
      loadBindSamples: mocks.loadBindSamples,
      stop: mocks.stop,
    }),
  };
});
vi.mock("vue-i18n", async (importOriginal) => ({ ...(await importOriginal<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: vi.fn(async () => {}) }));
vi.mock("@lucide/vue", () => ({
  Copy: { render: () => null },
  Loader2: { render: () => null },
  RefreshCcw: { render: () => null },
  ScanSearch: { render: () => null },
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
vi.mock("@/components/ui/tabs", () => {
  const passthrough = (slotName: string) =>
    defineComponent({
      inheritAttrs: false,
      props: { value: String, variant: String },
      setup(_, { attrs, slots }) {
        return () => h("div", { "data-slot": slotName, ...attrs }, slots.default?.());
      },
    });
  return {
    Tabs: passthrough("tabs"),
    TabsList: passthrough("tabs-list"),
    TabsTrigger: passthrough("tabs-trigger"),
    TabsContent: passthrough("tabs-content"),
  };
});

const connection = { id: "oracle", name: "Oracle prod", db_type: "oracle", host: "localhost", port: 1521, username: "APP" } as ConnectionConfig;
const row = { id: "17", serial: "8", instance: "1", container: "3", user: "APP", auditSession: "99", logonTime: "2026-10-21 10:00:00", sqlId: "0123456789abc" } as ProcessRow;

let app: App | undefined;
function mount(engine: "oracle" | "oceanbase-oracle" = "oracle") {
  const close = vi.fn();
  app = createApp(() => h(SessionDiagnostics, { connection, row, engine, database: "", versionMajor: 19, onClose: close }));
  app.mount(document.body.appendChild(document.createElement("div")));
  return close;
}
function setSnapshot(patch: Partial<SessionDiagnosticsSnapshot>) {
  mocks.snapshot!.value = { ...mocks.snapshot!.value, ...patch } as SessionDiagnosticsSnapshot;
}
function element(selector: string) {
  return document.querySelector<HTMLElement>(selector);
}
function button(label: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.trim() === label);
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  mocks.bindSamples!.value = undefined;
  mocks.snapshot!.value = emptySessionDiagnostics("oracle");
  mocks.busy!.value = false;
  mocks.error!.value = "";
  mocks.cleanupFailed!.value = false;
  mocks.refresh.mockClear();
  mocks.loadBindSamples.mockClear();
  mocks.diagnoseLatestSql.mockClear();
  mocks.stop.mockClear();
});

describe("SessionDiagnostics layout", () => {
  it("constrains the dialog so tabs and footer actions stay reachable", () => {
    mount();
    const content = element('[data-slot="dialog-content"]')!;
    expect(content.className).toContain("flex");
    expect(content.className).toContain("min-h-0");
    expect(content.className).toContain("flex-col");
    expect(content.className).toContain("overflow-hidden");
    expect(content.className).toContain("h-[min(86vh,820px)]");
    expect(content.className).toContain("max-w-[min(96vw,1180px)]");
    expect(content.className).toContain("p-0");
    expect(element('[data-slot="dialog-header"]')!.className).toContain("shrink-0");
    expect(element('[data-slot="dialog-header"]')!.className).toContain("pr-12");
    const footer = element('[data-slot="dialog-footer"]')!;
    expect(footer.className).toContain("shrink-0");
    expect(footer.className).toContain("flex-row");
    expect(footer.className).toContain("flex-wrap");
    expect(footer.className).toContain("!px-5");
    expect(footer.className).toContain("!py-3");
  });

  it("scrolls the tab row and gives the active tab a high-contrast background", () => {
    mount();
    const list = element('[data-slot="tabs-list"]')!;
    expect(list.className).toContain("!w-full");
    expect(list.className).toContain("!justify-start");
    expect(list.className).toContain("!overflow-x-auto");
    expect(list.className).toContain("!overflow-y-hidden");
    const triggers = [...document.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]')];
    expect(triggers).toHaveLength(4);
    for (const trigger of triggers) {
      expect(trigger.className).toContain("!flex-none");
      expect(trigger.className).toContain("data-active:!bg-primary");
      expect(trigger.className).toContain("data-active:!text-primary-foreground");
    }
  });

  it("shows the session change banner first, then the SQL snapshot change and generic stale banners", async () => {
    mount();
    setSnapshot({ sessionChanged: true, sqlChanged: true, stale: true });
    await nextTick();
    let statuses = [...document.querySelectorAll<HTMLElement>('[role="status"]')].map((node) => node.textContent);
    expect(statuses).toContain("sessionDiagnostics.sessionChanged");
    expect(statuses).not.toContain("sessionDiagnostics.sqlChanged");
    expect(statuses).not.toContain("sessionDiagnostics.stale");
    setSnapshot({ sessionChanged: false, sqlChanged: true, stale: true });
    await nextTick();
    statuses = [...document.querySelectorAll<HTMLElement>('[role="status"]')].map((node) => node.textContent);
    expect(statuses).toContain("sessionDiagnostics.sqlChanged");
    expect(statuses).not.toContain("sessionDiagnostics.stale");
    setSnapshot({ sessionChanged: false, sqlChanged: false, stale: true });
    await nextTick();
    expect([...document.querySelectorAll<HTMLElement>('[role="status"]')].map((node) => node.textContent)).toContain("sessionDiagnostics.stale");
  });

  it("offers Diagnose latest SQL only for Oracle and keeps refresh and close available", async () => {
    const close = mount("oceanbase-oracle");
    expect(button("sessionDiagnostics.diagnoseLatestSql")).toBeUndefined();
    expect(button("grid.refresh")).toBeTruthy();
    button("common.close")!.click();
    expect(close).toHaveBeenCalledOnce();
    app?.unmount();
    document.body.replaceChildren();
    app = undefined;
    mount("oracle");
    const latest = button("sessionDiagnostics.diagnoseLatestSql")!;
    expect(latest).toBeTruthy();
    latest.click();
    expect(mocks.diagnoseLatestSql).toHaveBeenCalledOnce();
    button("grid.refresh")!.click();
    expect(mocks.refresh).toHaveBeenCalledOnce();
    mocks.busy!.value = true;
    await nextTick();
    expect(button("sessionDiagnostics.stop")).toBeTruthy();
    expect(latest.disabled).toBe(true);
    expect(button("grid.refresh")!.disabled).toBe(true);
  });
});

it("requests historical Oracle bind samples only on an explicit click for the current SQL", async () => {
  mount();
  setSnapshot({ sql: { state: "ready", source: "GV$SQL", sampledAt: "", data: { text: "select :n from dual", completeness: "complete" } } });
  await nextTick();
  expect(mocks.loadBindSamples).not.toHaveBeenCalled();
  button("sessionDiagnostics.oracleBindSamples")!.click();
  expect(mocks.loadBindSamples).toHaveBeenCalledOnce();
  setSnapshot({ stale: true });
  await nextTick();
  expect(button("sessionDiagnostics.oracleBindSamples")).toBeUndefined();
});

it("shows the server diagnostic for a failed sample separately from the SQL", async () => {
  mount();
  setSnapshot({ sql: { state: "ready", source: "GV$SQL", sampledAt: "", data: { text: "select :n from dual", completeness: "complete" } } });
  mocks.bindSamples!.value = { state: "error", source: "GV$SQL_BIND_CAPTURE", sampledAt: "", error: "sample fixture failed" };
  await nextTick();
  expect(document.querySelector('section [role="alert"]')?.textContent).toBe("sample fixture failed");
});
