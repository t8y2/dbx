// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia } from "pinia";
import { createApp, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";

const state = vi.hoisted(() => {
  const reference = { serverEpoch: "e", connectionId: "c", clientSessionId: "client", sessionId: "d" };
  return { status: {} as Record<string, unknown>, sessionRef: reference, publicSnapshot: { generation: 4, executionStopped: false, runtimeExited: false }, readResultPage: vi.fn() };
});
vi.mock("@/stores/plDebugStore", () => ({ usePlDebugStore: () => state }));
import PlDebugOutcomePanel from "../PlDebugOutcomePanel.vue";

let app: App | undefined;
let pinia: ReturnType<typeof createPinia>;
beforeEach(() => {
  pinia = createPinia();
});
afterEach(() => {
  app?.unmount();
  disposePinia(pinia);
  document.body.replaceChildren();
  vi.clearAllMocks();
  state.publicSnapshot.executionStopped = false;
  state.publicSnapshot.runtimeExited = false;
});

describe("debug retained cursor outcome", () => {
  it.each([false, true])("distinguishes a pending run from a finished procedure without returned fields: %s", (executionStopped) => {
    state.status = { outParams: [], returnValue: null };
    state.publicSnapshot.executionStopped = executionStopped;
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    expect(root.textContent).toContain(executionStopped ? en.common.noResults : en.plDebug.outcome.empty);
    expect(root.textContent).not.toContain(executionStopped ? en.plDebug.outcome.empty : en.common.noResults);
  });

  it("renders an explicit null state when the wire omits the null value field", () => {
    state.status = { outParams: [{ name: "O_D", mode: "OUT", type: "NUMBER", state: "null" }], returnValue: null };
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    expect(root.querySelector("tbody tr td:nth-child(4) .text-muted-foreground")?.textContent).toBe("NULL");
  });
  it.each([
    { state: "empty", value: "", expected: en.plDebug.variables.emptyString },
    { state: "value", value: "NULL", expected: "'NULL'" },
    { state: "value", value: "0", expected: "0" },
    { state: "value", value: "false", expected: "false" },
    { state: "unknown", value: null, expected: en.plDebug.variables.unread },
    { state: "error", value: null, expected: en.plDebug.variables.readError },
  ])("keeps $state/$value distinct from SQL NULL", ({ state: valueState, value, expected }) => {
    state.status = { outParams: [{ name: "O", mode: "OUT", type: "VARCHAR2", state: valueState, value }], returnValue: null };
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    expect(root.querySelector("tbody tr td:nth-child(4)")?.textContent).toBe(expected);
    expect(root.querySelector("tbody tr td:nth-child(4) .text-muted-foreground")).toBeNull();
  });
  it.each([false, true])("reads rows through the acknowledged debug session after program stop, with runtime exit %s", async (runtimeExited) => {
    state.publicSnapshot.executionStopped = true;
    state.publicSnapshot.runtimeExited = runtimeExited;
    const result = {
      generation: "g",
      resultId: "rows",
      kind: "rows",
      columns: [
        { name: "N", typeName: "NUMBER" },
        { name: "EMPTY", typeName: "VARCHAR2" },
        { name: "TEXT", typeName: "VARCHAR2" },
      ],
      length: 1,
      lengthUnit: "rows",
      complete: true,
      truncated: false,
      state: "available",
    };
    state.status = { outParams: [{ name: "C", mode: "OUT", type: "REF CURSOR", value: null, resultRef: result }], returnValue: null };
    state.readResultPage.mockResolvedValue({ ...result, offset: 0, nextOffset: 1, eof: true, rows: [[{ state: "value", value: "42" }, { state: "null" }, { state: "value", value: "NULL" }]] });
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    expect(root.querySelector('button[aria-label="View result"]')).toBeNull();
    await vi.waitFor(() => expect(root.textContent).toContain("42"));
    const cells = [...root.querySelectorAll("section tbody td")];
    expect(cells.map((cell) => cell.textContent)).toEqual(["42", "NULL", "'NULL'"]);
    expect(cells[1]?.querySelector(".text-muted-foreground")).not.toBeNull();
    expect(state.readResultPage).toHaveBeenCalledWith(state.sessionRef, 4, { generation: "g", resultId: "rows", offset: 0, limit: 100 });
  });

  it("pages through the thousandth retained row after the execution and runtime have ended", async () => {
    state.publicSnapshot.executionStopped = state.publicSnapshot.runtimeExited = true;
    const result = { generation: "g", resultId: "paged-cursor", kind: "rows", columns: [{ name: "N", typeName: "NUMBER" }], length: 1000, lengthUnit: "rows", complete: true, truncated: false, state: "available" };
    state.status = { outParams: [{ name: "C", mode: "OUT", type: "REF CURSOR", value: null, resultRef: result }] };
    state.readResultPage.mockImplementation(async (_reference, _generation, { offset, limit }) => {
      const nextOffset = Math.min(offset + limit, result.length);
      return { ...result, offset, nextOffset, eof: nextOffset === result.length, rows: Array.from({ length: nextOffset - offset }, (_, index) => [{ state: "value", value: String(offset + index + 1) }]) };
    });
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    const lastCell = () => [...root.querySelectorAll("section tbody td")].at(-1)?.textContent;
    await vi.waitFor(() => expect(lastCell()).toBe("100"));
    for (let expected = 200; expected <= 1000; expected += 100) {
      const next = [...root.querySelectorAll<HTMLButtonElement>("section button")].find((element) => element.textContent?.trim() === en.plDebug.results.next);
      expect(next?.disabled).toBe(false);
      next!.click();
      await vi.waitFor(() => expect(lastCell()).toBe(String(expected)));
    }
    expect(state.readResultPage).toHaveBeenCalledTimes(10);
    expect(state.readResultPage).toHaveBeenLastCalledWith(state.sessionRef, 4, { generation: "g", resultId: "paged-cursor", offset: 900, limit: 100 });
    expect([...root.querySelectorAll("section button")].some((element) => element.textContent?.trim() === en.plDebug.results.next)).toBe(false);
  });

  it("selects and reads a function return cursor separately from its OUT cursor", async () => {
    state.publicSnapshot.executionStopped = state.publicSnapshot.runtimeExited = true;
    const out = { generation: "g", resultId: "out-cursor", kind: "rows", columns: [{ name: "OUT", typeName: "VARCHAR2" }], length: 1, lengthUnit: "rows", complete: true, truncated: false, state: "available" };
    const returned = { ...out, resultId: "returned-cursor", columns: [{ name: "RETURNED", typeName: "VARCHAR2" }] };
    state.status = {
      outParams: [{ name: "P_ROWS", mode: "OUT", type: "REF CURSOR", state: "value", value: null, resultRef: out }],
      returnValue: { type: "REF CURSOR", state: "value", value: null, resultRef: returned },
    };
    state.readResultPage.mockImplementation(async (_reference, _generation, { resultId }) => {
      const result = resultId === out.resultId ? out : returned;
      const value = resultId === out.resultId ? "from OUT" : "from RETURN";
      return { ...result, offset: 0, nextOffset: 1, eof: true, rows: [[{ state: "value", value }]] };
    });
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    await vi.waitFor(() => expect(root.querySelector("section tbody td")?.textContent).toBe("from OUT"));
    const selectReturn = [...root.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === en.plDebug.outcome.returnLabel);
    expect(selectReturn).toBeDefined();
    selectReturn!.click();
    await vi.waitFor(() => expect(root.querySelector("section tbody td")?.textContent).toBe("from RETURN"));
    expect(state.readResultPage).toHaveBeenNthCalledWith(1, state.sessionRef, 4, { generation: "g", resultId: "out-cursor", offset: 0, limit: 100 });
    expect(state.readResultPage).toHaveBeenNthCalledWith(2, state.sessionRef, 4, { generation: "g", resultId: "returned-cursor", offset: 0, limit: 100 });
    expect(state.readResultPage).toHaveBeenCalledTimes(2);
  });

  it("keeps an older agent's inline cursor preview and not-open state without requesting a result page", () => {
    state.status = {
      outParams: [{ name: "C", mode: "OUT", type: "REF CURSOR", value: null, cursorPreview: { columns: ["RAW"], rows: [[null], ["NULL"]], complete: true } }],
      returnValue: { type: "REF CURSOR", state: "not_open", value: null },
    };
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    const preview = root.querySelector('table[aria-label="C"]');
    expect([...preview!.querySelectorAll("tbody td")].map((cell) => cell.textContent)).toEqual(["NULL", "'NULL'"]);
    expect(root.textContent).toContain(en.plDebug.outcome.cursorNotOpen);
    expect(state.readResultPage).not.toHaveBeenCalled();
  });
  it.each([
    { error: "cursor_read_failed", sqlState: "HY000", vendorCode: 17002, errorPath: "OUT.C", expected: "cursor_read_failed · OUT.C · HY000 · 17002" },
    { truncated: true, expected: en.plDebug.results.partial },
    { cursorReleaseState: "unknown", expected: en.plDebug.recovery.release.unknown },
    { locatorReleaseState: "unknown", expected: en.plDebug.results.partial },
  ])("keeps incomplete zero-row outcomes distinct from empty: $expected", async ({ expected, ...detail }) => {
    const result = { generation: "g", resultId: "rows", kind: "rows", columns: [], length: 0, lengthUnit: "rows", complete: false, truncated: false, state: "partial", ...detail };
    state.status = { outParams: [{ name: "C", mode: "OUT", type: "REF CURSOR", value: null, resultRef: result }], returnValue: null };
    state.readResultPage.mockResolvedValue({ ...result, offset: 0, nextOffset: 0, eof: true, rows: [] });
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    expect(root.textContent).toContain(expected);
    await vi.waitFor(() => expect(state.readResultPage).toHaveBeenCalled());
    await vi.waitFor(() => expect(root.querySelectorAll("table")).toHaveLength(2));
    expect(root.textContent).toContain(expected);
    expect(root.textContent).not.toContain(en.common.noResults);
  });

  it("shows confirmed empty rows without treating a diagnostic path as an error", async () => {
    const result = { generation: "g", resultId: "rows", kind: "rows", columns: [], length: 0, lengthUnit: "rows", complete: true, truncated: false, state: "available", errorPath: "OUT.C" };
    state.status = { outParams: [{ name: "C", mode: "OUT", type: "REF CURSOR", value: null, resultRef: result }], returnValue: null };
    state.readResultPage.mockResolvedValue({ ...result, offset: 0, nextOffset: 0, eof: true, rows: [] });
    const root = document.createElement("div");
    document.body.append(root);
    app = createApp(PlDebugOutcomePanel).use(pinia);
    app.use(createI18n({ legacy: false, locale: "en", messages: { en } })).mount(root);
    await vi.waitFor(() => expect(root.textContent).toContain(en.common.noResults));
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });
});
