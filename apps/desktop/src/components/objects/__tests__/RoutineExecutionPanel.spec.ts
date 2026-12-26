// @vitest-environment happy-dom
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
import { createApp, h, nextTick, reactive, type App } from "vue";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createPinia, disposePinia } from "pinia";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { PlDebugInspectResult } from "@/lib/debug/plDebugProtocol";

const api = vi.hoisted(() => ({ plRoutineInspect: vi.fn(), plRoutineExecute: vi.fn(), plRoutineStatus: vi.fn(), plRoutineReleaseResults: vi.fn(), plRoutineGetResultPage: vi.fn(), plRoutineCancel: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
const query = vi.hoisted(() => ({ tabs: [] as Record<string, unknown>[], commitTransaction: vi.fn(), rollbackTransaction: vi.fn(), setAutoCommit: vi.fn() }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => query }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => ({ id: "c", db_type: "oracle" }) }) }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: (options: { execute: () => Promise<unknown> }) => options.execute() }));
import RoutineExecutionPanel from "../RoutineExecutionPanel.vue";
import { useRoutineExecutionStore } from "@/stores/routineExecutionStore";

let app: App | undefined;
let pinia: ReturnType<typeof createPinia>;
const target = { connectionId: "c", database: "DB", schema: "App", objectType: "PROCEDURE", objectName: "Call" };
function inspection(): PlDebugInspectResult {
  const parameters = [
    { name: "N", position: 1, sequence: 1, dataLevel: 0, mode: "IN" as const, type: "NUMBER", typeOwner: null, typeName: null, typeSubname: null, defaulted: "Y" },
    { name: "TEXT", position: 2, sequence: 2, dataLevel: 0, mode: "IN OUT" as const, type: "CLOB", typeOwner: null, typeName: null, typeSubname: null, defaulted: "N" },
    { name: "MESSAGE", position: 3, sequence: 3, dataLevel: 0, mode: "IN" as const, type: "VARCHAR2", typeOwner: null, typeName: null, typeSubname: null, defaulted: "Y" },
    { name: "EMPTY", position: 4, sequence: 4, dataLevel: 0, mode: "IN" as const, type: "NUMBER", typeOwner: null, typeName: null, typeSubname: null, defaulted: "Y" },
  ];
  return {
    connectionRevision: "",
    capabilities: { routineExecute: true },
    targetPreview: {
      schema: "App",
      state: "available",
      candidates: [
        {
          signature: { schema: "App", objectName: "Call", packageName: null, objectType: "PROCEDURE", objectId: "1", subprogramId: 1, status: "VALID", signatureVersion: 2, arguments: parameters },
          parameters: parameters.map((argument, index) => ({ ...argument, defaultExpression: ["5", undefined, "'ABC'", "NULL"][index] })),
          returnValue: null,
          parameterTransport: "implemented",
        },
      ],
    },
  };
}
async function mount() {
  query.tabs = reactive(query.tabs);
  const host = document.createElement("div");
  document.body.append(host);
  app = createApp({ render: () => h(TooltipProvider, null, { default: () => h(RoutineExecutionPanel, { tabId: "tab", target }) }) });
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="N"]')).not.toBeNull());
  return host;
}
function button(host: HTMLElement, label: string) {
  return host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}
beforeEach(() => {
  pinia = createPinia();
  vi.resetAllMocks();
  query.tabs = [];
  i18n.global.locale.value = "en";
  api.plRoutineInspect.mockResolvedValue(inspection());
  api.plRoutineReleaseResults.mockResolvedValue(undefined);
  api.plRoutineExecute.mockImplementation(async (request) => ({ executionId: request.executionId, state: "ended", executionOutcome: "succeeded", outParams: [{ name: "TEXT", mode: "IN OUT", type: "CLOB", state: "value", value: "汉😀".repeat(2001) }], output: "actual output", outputComplete: true }));
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  disposePinia(pinia);
  document.body.innerHTML = "";
});

describe("ordinary routine page", () => {
  it.each([
    { edit: false, expectedNumber: ["default", null], expectedEmpty: ["default", null] },
    { edit: true, expectedNumber: ["value", "42"], expectedEmpty: ["null", null] },
  ])("displays declared SQL defaults and binds only explicit edits ($edit)", async ({ edit, expectedNumber, expectedEmpty }) => {
    const host = await mount();
    const input = (name: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
    expect([input("N").value, input("MESSAGE").value, input("EMPTY").value]).toEqual(["5", "'ABC'", "NULL"]);
    if (edit) {
      input("N").value = "42";
      input("N").dispatchEvent(new Event("input", { bubbles: true }));
      input("EMPTY").value = "";
      input("EMPTY").dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
    }
    button(host, i18n.global.t("contextMenu.executeProcedure")).click();
    await vi.waitFor(() => expect(api.plRoutineExecute).toHaveBeenCalledTimes(1));
    const { params, targetSignature } = api.plRoutineExecute.mock.calls[0]![0].target;
    expect(params.map(({ inputState, value }: { inputState: string; value: string | null }) => [inputState, value])).toEqual([expectedNumber, ["null", null], ["default", null], expectedEmpty]);
    expect(targetSignature).toEqual(inspection().targetPreview!.candidates[0]!.signature);
  });

  it("keeps rollback and refresh available after a routine transaction loses its finish receipt", async () => {
    query.tabs = [{ id: "tab", mode: "pl-routine", autoCommit: false, txnSessionId: "original-txn", txnStatus: "unknown", txnNotice: "Rollback receipt was lost" }];
    const host = await mount();
    expect(host.textContent).toContain("Rollback receipt was lost");
    expect(button(host, i18n.global.t("contextMenu.executeProcedure")).disabled).toBe(true);
    expect(button(host, i18n.global.t("toolbar.commit")).disabled).toBe(true);
    expect(button(host, i18n.global.t("toolbar.rollback")).disabled).toBe(false);
    expect(button(host, i18n.global.t("plDebug.start.refresh")).disabled).toBe(false);
    expect(api.plRoutineExecute).not.toHaveBeenCalled();
  });

  it("automatically shows one retained result detail without nesting a grid or starting the business again", async () => {
    const cursor = { generation: "g", resultId: "rows", kind: "rows" as const, columns: [{ name: "N", typeName: "NUMBER" }], length: 1, lengthUnit: "rows" as const, complete: false, truncated: false, state: "partial" as const, error: "Retained cursor diagnostic" };
    const text = { generation: "g", resultId: "text", encoding: "utf16" as const, length: 6, lengthUnit: "utf16" as const, complete: true, truncated: false, state: "available" as const };
    api.plRoutineGetResultPage.mockImplementation(async (_connection, _execution, _generation, resultId) => (resultId === "rows" ? { ...cursor, offset: 0, nextOffset: 1, eof: true, rows: [[{ state: "value", value: "42" }]] } : { ...text, offset: 0, nextOffset: 6, eof: true, data: "汉😀xyz" }));
    const host = await mount();
    const workspace = useRoutineExecutionStore(pinia).workspaces.tab!;
    workspace.executionId = "run";
    workspace.snapshot = {
      executionId: "run",
      state: "ended",
      executionOutcome: "succeeded",
      outParams: [
        { name: "ROWS_OUT", mode: "OUT", type: "REF CURSOR", value: null, resultRef: cursor },
        { name: "TEXT_OUT", mode: "OUT", type: "CLOB", value: null, resultRef: text },
      ],
    };
    await vi.waitFor(() => expect(host.textContent).toContain("42"));
    expect(host.querySelector("td table")).toBeNull();
    expect(host.querySelector('button[aria-label="View result"]')).toBeNull();
    expect(api.plRoutineGetResultPage).toHaveBeenCalledTimes(1);
    [...host.querySelectorAll<HTMLButtonElement>("tbody tr td:first-child button")].find((entry) => entry.textContent === "TEXT_OUT")!.click();
    await vi.waitFor(() => expect(host.querySelector("pre")?.textContent).toBe("汉😀xyz"));
    expect(host.textContent).toContain("Retained cursor diagnostic");
    const download = button(host, "Save result");
    expect(download.textContent?.trim()).toBe("");
    expect(download.title).toBe("Save result");
    expect(api.plRoutineExecute).not.toHaveBeenCalled();
    expect(api.plRoutineReleaseResults).not.toHaveBeenCalled();
  });
  it("shows an execution rejection returned in the original successful HTTP response", async () => {
    api.plRoutineExecute.mockImplementation(async (request) => ({ executionId: request.executionId, state: "ended", executionOutcome: "not_started", executionError: "ORA-01031: insufficient privileges", outParams: [] }));
    const host = await mount();
    button(host, i18n.global.t("contextMenu.executeProcedure")).click();
    await vi.waitFor(() => expect(host.textContent).toContain("ORA-01031: insufficient privileges"));
  });

  it("shows business errors separately from result and output capture errors", async () => {
    const host = await mount();
    const store = useRoutineExecutionStore(pinia);
    store.workspaces.tab!.snapshot = { executionId: "run", state: "ended", executionOutcome: "failed", businessError: "ORA-20001: target failed", resultError: "cursor capture failed", outputError: "output unavailable", output: "before failure" };
    await nextTick();
    expect(host.textContent).toContain("ORA-20001: target failed");
    expect(host.textContent).toContain("cursor capture failed");
    const output = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((entry) => entry.textContent?.trim() === i18n.global.t("plDebug.panel.output"))!;
    output.click();
    await nextTick();
    expect(host.textContent).toContain("output unavailable");
    expect(host.textContent).toContain("before failure");
  });
});
