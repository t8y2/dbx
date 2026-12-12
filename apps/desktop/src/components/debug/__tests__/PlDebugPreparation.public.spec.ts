// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, reactive, type App } from "vue";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import type { PlDebugInspectResult, PlDebugReceipt, PlDebugSnapshot, PlDebugTargetSignature } from "@/lib/debug/plDebugProtocol";

const tab = vi.hoisted(() => ({ open: vi.fn(), source: vi.fn(), drafts: [] as Array<{ id: string; connectionId: string; database: string; sql: string; originalSql: string; externalSqlPath?: string; objectSource?: { name: string; schema: string; objectType: string } }> }));
const guard = vi.hoisted(() => ({ run: vi.fn() }));
const settings = vi.hoisted(() => ({ productionDatabases: [] as string[] }));
const savedSource = vi.hoisted(() => ({ read: vi.fn(), editable: vi.fn() }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/backend/api")>()), getObjectSource: savedSource.read, buildEditableObjectSource: savedSource.editable }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tabs: tab.drafts, isTabDirty: (source: (typeof tab.drafts)[number]) => Boolean(source.sql.trim() && source.sql !== source.originalSql), openPlDebugTab: tab.open, openObjectSourceTabPending: tab.source }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [{ id: "conn", name: "Fixture", production_databases: settings.productionDatabases }], connectionStateRevision: () => 5 }) }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/debugLog", () => ({ appendDebugLog: vi.fn(), isDebugLoggingEnabled: () => false }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: (options: unknown) => guard.run(options) }));

import i18n from "@/i18n";
import PlDebugPreparation from "../PlDebugPreparation.vue";
import { launchPlDebug, launchPlDebugAnonymous, launchPlDebugFromEditor } from "../plDebugLaunch";
import { usePlDebugStore } from "@/stores/plDebugStore";

let app: App;
let pinia: ReturnType<typeof createPinia>;
let inspection: PlDebugInspectResult;
let compileResult: Record<string, unknown> | null;
let loseCompilation: boolean;
let compilationReadbackFailure: boolean;
let currentDiagnostic: string;
let compileGate: Promise<void> | null;
let preparationState: "ready" | "requires_compile" | "unknown";
let compileStatus: "VALID" | "INVALID";
let compileReleaseState: "released" | "unconfirmed";
let replaceDefinitionAfterCompile: boolean;
let laterCompilation: boolean;
let oldCompilationAgent: boolean;
let compileDefinition: string;
let snapshot: PlDebugSnapshot;
let rejectStart: boolean;
let unconfirmedStart: boolean;
let fetchMock: ReturnType<typeof vi.fn>;
const calls: Array<{ path: string; body: Record<string, any> }> = [];
const receipts = new Map<string, PlDebugReceipt>();
const target = { connectionId: "conn", database: "APP", databaseType: "oracle" as const, schema: 'Mixed"Owner', objectType: "PROCEDURE", objectName: "Exact.Name", packageName: " A Pkg " };

function candidate(id = 7): NonNullable<PlDebugInspectResult["targetPreview"]>["candidates"][number] {
  const args: PlDebugTargetSignature["arguments"] = [
    { name: "N", position: 1, sequence: 1, dataLevel: 0, mode: "IN", type: "NUMBER", typeOwner: null, typeName: null, typeSubname: null, defaulted: "N" },
    { name: "T", position: 2, sequence: 2, dataLevel: 0, mode: "IN", type: "VARCHAR2", typeOwner: null, typeName: null, typeSubname: null, defaulted: "Y" },
    { name: "R", position: 3, sequence: 3, dataLevel: 0, mode: "OUT", type: "VARCHAR2", typeOwner: null, typeName: null, typeSubname: null, defaulted: "N" },
  ];
  return { signature: { schema: target.schema, objectName: target.objectName, packageName: target.packageName, objectType: "PROCEDURE", objectId: "9007199254740993123", subprogramId: id, status: "VALID", arguments: args }, parameters: args, returnValue: null, parameterTransport: "implemented" };
}

function compileSources(unit: { schema: string; objectType: string; objectName: string }) {
  const identity = { owner: unit.schema, name: unit.objectName, state: "candidate", status: "VALID" };
  const units = [
    {
      ...identity,
      objectType: unit.objectType,
      objectId: "compile-object-id",
      lastDdl: laterCompilation ? "third-version" : compileResult ? "compiled-version" : "before",
      lines: [{ line: 1, text: compileResult && replaceDefinitionAfterCompile ? "changed" : compileDefinition }],
    },
  ];
  if (unit.objectType === "PACKAGE BODY") {
    units.push({ ...identity, objectType: "PACKAGE", objectId: candidate().signature.objectId, lastDdl: "before", lines: [{ line: 1, text: "declaration" }] });
  }
  return units;
}

function frozenCandidate(bodySource: string) {
  const entry = candidate();
  entry.signature = {
    ...entry.signature,
    signatureVersion: 2,
    metadataPreparation: "type_only",
    argumentDetails: [],
    typeGraph: { nodes: [], versions: [] },
    targetVersion: {
      reference: { owner: target.schema, name: target.packageName },
      objects: [
        { OBJECT_TYPE: "PACKAGE", OBJECT_ID: entry.signature.objectId, STATUS: "VALID", LAST_DDL_TIME: "before" },
        { OBJECT_TYPE: "PACKAGE BODY", OBJECT_ID: "compile-object-id", STATUS: "VALID", LAST_DDL_TIME: "before" },
      ],
      source: [
        { TYPE: "PACKAGE", LINE: "1", TEXT: "declaration" },
        { TYPE: "PACKAGE BODY", LINE: "1", TEXT: bodySource },
      ],
    },
  };
  return entry;
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  i18n.global.locale.value = "en";
  rejectStart = false;
  unconfirmedStart = false;
  calls.length = 0;
  receipts.clear();
  tab.open.mockClear();
  tab.source.mockClear();
  tab.drafts = reactive([]);
  settings.productionDatabases = [];
  compileResult = null;
  loseCompilation = false;
  compilationReadbackFailure = false;
  currentDiagnostic = "current dictionary diagnostic";
  compileGate = null;
  preparationState = "ready";
  compileStatus = "INVALID";
  compileReleaseState = "released";
  replaceDefinitionAfterCompile = false;
  laterCompilation = false;
  oldCompilationAgent = false;
  compileDefinition = "original";
  guard.run.mockClear();
  savedSource.read.mockReset();
  savedSource.editable.mockReset();
  guard.run.mockImplementation((options: { execute: () => Promise<unknown> }) => options.execute());
  inspection = { connectionRevision: "epoch:5", capabilities: { supported: true }, targetPreview: { schema: target.schema, state: "available", candidates: [candidate()] } };
  fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    const path = url.split("/").pop()!;
    const body = JSON.parse(String(options.body));
    calls.push({ path, body });
    let result: unknown;
    if (path === "bootstrap") result = { serverEpoch: "epoch", heartbeatSeconds: 3600, leaseSeconds: 120, cleanupSeconds: 60 };
    else if (path === "inspect") {
      if (body.target?.metadataPreparation === "debug_compile") {
        const { schema, objectType, objectName, packageName } = body.target;
        const unit = { schema: schema ?? target.schema, objectName: packageName ?? objectName, objectType: packageName ? "PACKAGE BODY" : objectType };
        result = {
          connectionRevision: "epoch:5",
          capabilities: { supported: true },
          compilePreview: {
            ...unit,
            sql: 'ALTER PACKAGE "Mixed""Owner"." A Pkg " COMPILE DEBUG BODY REUSE SETTINGS',
            reusesSettings: true,
            sources: compileSources(unit),
            signatures: inspection.targetPreview?.candidates.map((entry) => entry.signature),
            canCompile: true,
            state: "available",
            settings: { state: compileResult && compileStatus === "VALID" && preparationState === "requires_compile" ? "ready" : preparationState },
          },
          compileObservation: { ...unit, readback: { status: "VALID", diagnosticsComplete: true, diagnostics: [{ line: "5", position: "3", text: currentDiagnostic }] } },
        };
      } else result = inspection;
    } else if (path === "compile") {
      if (compileGate) await compileGate;
      if (compilationReadbackFailure) currentDiagnostic = "new dictionary diagnostic after DDL";
      compileResult = {
        serverEpoch: body.serverEpoch,
        operationId: body.operationId,
        connectionId: body.connectionId,
        clientSessionId: body.clientSessionId,
        target: { schema: body.preview.schema, objectName: body.preview.objectName, objectType: body.preview.objectType },
        dispatched: true,
        ddlState: "executed",
        finished: true,
        releaseState: compileReleaseState,
        error: null,
        cleanupError: null,
        result: compilationReadbackFailure
          ? { readbackError: "initial readback lost" }
          : {
              readback: { objectId: "compile-object-id", status: compileStatus, settings: { state: "ready" }, diagnosticsComplete: true, diagnostics: compileStatus === "VALID" ? [] : [{ line: "5", position: "3", text: "PLS-00201: missing name", attribute: "ERROR" }] },
              ...(oldCompilationAgent ? {} : { postCompileSources: body.preview.sources.map((source: { objectType: string; lastDdl: string }) => ({ ...source, lastDdl: source.objectType === body.preview.objectType ? "compiled-version" : source.lastDdl })) }),
            },
      };
      if (loseCompilation) throw new Error("compile response lost");
      result = { ...compileResult, dispatched: false, ddlState: "not_started", finished: false, releaseState: "unconfirmed", result: null };
    } else if (path === "compile-status") result = compileResult;
    else if (path === "start") {
      if (rejectStart)
        return new Response(
          JSON.stringify({ version: 1, code: "DBX-PLDEBUG-1001", messageKey: "backendErrors.plDebug.admissionRejected", messageParams: {}, source: "legacyBackend", origin: { subsystem: "backend", adapter: "legacy" }, operationOutcome: "not_started", detail: "Refresh the stale target preview" }),
          { status: 500 },
        );
      snapshot = {
        serverEpoch: "epoch",
        sessionId: "original",
        connectionId: body.connectionId,
        clientSessionId: body.clientSessionId,
        database: body.database,
        startOperationId: body.operationId,
        generation: 1,
        revision: 2,
        stopRevision: 1,
        state: "paused",
        startState: "succeeded",
        executionOutcome: "pending",
        executionStopped: false,
        transactionOutcome: "pending",
        releaseState: "open",
        runtimeExited: false,
        closing: false,
        activeOperationId: null,
        target: body.target,
      };
      result = { serverEpoch: "epoch", sessionId: "original", operationId: body.operationId, generation: 1, revision: 2, state: "succeeded", dispatched: true, result: snapshot, error: null } satisfies PlDebugReceipt;
      if (unconfirmedStart) {
        snapshot.state = "running";
        snapshot.startState = "running";
        (result as PlDebugReceipt).state = "unknown";
      }
      receipts.set(body.operationId, result as PlDebugReceipt);
    } else if (path === "operation") result = receipts.get(body.operationId);
    else if (path === "status") result = snapshot;
    else throw new Error(`Unexpected boundary ${path}`);
    return new Response(JSON.stringify(result), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  pinia = createPinia();
  setActivePinia(pinia);
  const root = document.createElement("div");
  document.body.append(root);
  app = createApp(PlDebugPreparation);
  app.use(pinia).use(i18n).mount(root);
});

afterEach(() => {
  app.unmount();
  disposePinia(pinia);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === text);
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}

async function openNamed() {
  await launchPlDebug(target);
  expect(tab.open).toHaveBeenCalled();
  await vi.waitFor(() => expect(document.querySelector('input[aria-label="N"]')).not.toBeNull());
}

function input(name: string, value: string) {
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("public debugger preparation workspace", () => {
  function compositeCandidate(collection = false) {
    const argument = { ...candidate().parameters[0]!, name: "X", type: "EXT", typeOwner: "S", typeName: collection ? "A" : "R", typeSubname: "P", mode: "IN OUT" as const };
    const reference = { owner: "S", packageName: "P", typeName: argument.typeName };
    const selected = candidate();
    selected.parameters = [argument];
    selected.signature = {
      ...selected.signature,
      arguments: [argument],
      signatureVersion: 2,
      metadataPreparation: "type_only",
      typeBindings: [{ sequence: 1, reference }],
      argumentDetails: [],
      targetVersion: { objects: [], source: [] },
      typeGraph: {
        versions: [],
        nodes: [
          {
            reference: { owner: "S", packageName: "P", typeName: "R" },
            definition: { TYPECODE: "PL/SQL RECORD" },
            attributes: [
              { ATTR_NAME: "N", ATTR_TYPE_NAME: "NUMBER" },
              { ATTR_NAME: "ITEMS", ATTR_TYPE_OWNER: "S", ATTR_TYPE_PACKAGE: "P", ATTR_TYPE_NAME: "A" },
            ],
            collections: [],
          },
          { reference: { owner: "S", packageName: "P", typeName: "A" }, definition: { TYPECODE: "COLLECTION" }, attributes: [], collections: [{ COLL_TYPE: "TABLE", ELEM_TYPE_NAME: "NUMBER", ...(collection ? {} : { INDEX_BY: "BINARY_INTEGER" }) }] },
        ],
      },
    };
    return selected;
  }

  it("prepares Oracle types and upgrades the matching legacy composite draft before starting", async () => {
    const prepared = compositeCandidate(true);
    const legacy = JSON.parse(JSON.stringify(prepared)) as typeof prepared;
    delete legacy.signature.signatureVersion;
    delete legacy.signature.metadataPreparation;
    delete legacy.signature.typeGraph;
    delete legacy.signature.typeBindings;
    legacy.parameterTransport = "not_implemented";
    inspection.targetPreview!.candidates = [legacy];
    await launchPlDebug(target);
    await vi.waitFor(() => expect(button("Load parameter types").disabled).toBe(false));
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [prepared] } };
    button("Load parameter types").click();
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    expect(calls.filter((call) => call.path === "inspect").at(-1)!.body.target.metadataPreparation).toBe("type_only");
    button("Add entry").click();
    await nextTick();
    input("X[1]", "7");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    const submitted = calls.find((call) => call.path === "start")!.body.target;
    expect(submitted.metadataPreparation).toBe("type_only");
    expect(submitted.targetSignature).toEqual(prepared.signature);
    expect(submitted.params[0].typedValue).toEqual({ kind: "collection", value: [{ index: "1", value: { kind: "number", value: "7" } }] });
  });

  it("prepares and starts a named function with a cursor return without submitting it as an argument", async () => {
    const returned: PlDebugTargetSignature["arguments"][number] = { name: null, position: 0, sequence: 1, dataLevel: 0, mode: "OUT", type: "REF CURSOR", typeOwner: "SYS", typeName: "STANDARD", typeSubname: "SYS_REFCURSOR", defaulted: "N" };
    const out = { ...returned, name: "P_ROWS", position: 1, sequence: 2, typeOwner: null, typeName: null, typeSubname: null };
    const legacy = {
      ...candidate(),
      signature: { ...candidate().signature, objectType: "FUNCTION" as const, arguments: [returned, out] },
      parameters: [out],
      returnValue: returned,
    };
    inspection.targetPreview!.candidates = [legacy];
    await launchPlDebug({ ...target, objectType: "FUNCTION" });
    await vi.waitFor(() => expect(button("Load parameter types").disabled).toBe(false));
    expect(document.body.textContent).toContain("Return type: REF CURSOR");
    const signature: PlDebugTargetSignature = { ...legacy.signature, signatureVersion: 2, metadataPreparation: "type_only", argumentDetails: [], typeBindings: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } };
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [{ ...legacy, signature }] } };
    button("Load parameter types").click();
    await vi.waitFor(() => expect(calls.filter((call) => call.path === "inspect").at(-1)?.body.target).toMatchObject({ objectType: "FUNCTION", metadataPreparation: "type_only" }));
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")?.body.target).toMatchObject({
      objectType: "FUNCTION",
      targetSignature: signature,
      params: [{ name: "P_ROWS", mode: "OUT", type: "REF CURSOR", value: null }],
    });
    expect(calls.find((call) => call.path === "start")?.body.target.params).toHaveLength(1);
  });

  it("edits exact record fields and sparse decimal indexes through the public launch path", async () => {
    inspection.targetPreview!.candidates = [compositeCandidate()];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X.N: Set value"]')).not.toBeNull());
    expect(document.body.textContent).toContain("field initializers or constructors");
    (document.querySelector('input[aria-label="X.N: Set value"]') as HTMLInputElement).click();
    await nextTick();
    input("X.N", "12345678901234567890123456789012345678");
    (document.querySelector('input[aria-label="X.ITEMS: Set value"]') as HTMLInputElement).click();
    await nextTick();
    button("Add entry").click();
    await nextTick();
    input("X.ITEMS[1]: Index", "-2");
    await nextTick();
    input("X.ITEMS[-2]", "7");
    await nextTick();
    expect(button("Start debugging").disabled).toBe(false);
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([
      {
        name: "X",
        type: "EXT",
        mode: "IN OUT",
        value: null,
        inputState: "value",
        typedValue: {
          kind: "record",
          value: [
            { name: "N", value: { kind: "number", value: "12345678901234567890123456789012345678" } },
            { name: "ITEMS", value: { kind: "collection", value: [{ index: "-2", value: { kind: "number", value: "7" } }] } },
          ],
        },
      },
    ]);
  });

  it("requires an explicit object constructor and preserves each constructor, default and NULL draft", async () => {
    const selected = compositeCandidate();
    const reference = { owner: "S", packageName: null, typeName: "T" };
    selected.parameters[0]!.typeName = "T";
    selected.parameters[0]!.typeSubname = null;
    selected.signature.typeBindings = [{ sequence: 1, reference }];
    selected.signature.typeGraph = {
      versions: [],
      nodes: [
        {
          reference,
          definition: { TYPECODE: "OBJECT", FINAL: "YES", INSTANTIABLE: "YES" },
          attributes: [],
          collections: [],
          constructorCalls: {
            state: "resolved",
            constructors: [
              { id: "user-1", origin: "user", parameters: [{ name: "N", type: { ATTR_TYPE_NAME: "NUMBER" }, defaulted: false }] },
              {
                id: "user-2",
                origin: "user",
                parameters: [
                  { name: "LABEL", type: { ATTR_TYPE_NAME: "VARCHAR2" }, defaulted: false },
                  { name: "EXTRA", type: { ATTR_TYPE_NAME: "NUMBER" }, defaulted: true },
                ],
              },
            ],
          },
        },
      ],
    };
    inspection.targetPreview!.candidates = [selected];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    const nullBox = () => document.querySelector<HTMLInputElement>('input[aria-label="X: SQL NULL"]')!;
    expect(nullBox().checked).toBe(true);
    nullBox().click();
    await nextTick();
    await nextTick();
    expect(button("Start debugging").disabled).toBe(true);
    const choose = async (id: string) => {
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="X: Constructor"]')!;
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
    };
    await choose("user-1");
    input("X.N", "12345678901234567890123456789012345678");
    await nextTick();
    await choose("user-2");
    input("X.LABEL", "label😀");
    await nextTick();
    const defaultBox = () => document.querySelector<HTMLInputElement>('input[aria-label="X.EXTRA: Use default"]')!;
    expect(defaultBox().checked).toBe(true);
    defaultBox().click();
    await nextTick();
    input("X.EXTRA", "9");
    await nextTick();
    defaultBox().click();
    await nextTick();
    defaultBox().click();
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.EXTRA"]')!.value).toBe("9");
    await choose("user-1");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.N"]')!.value).toBe("12345678901234567890123456789012345678");
    nullBox().click();
    await nextTick();
    nullBox().click();
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.N"]')!.value).toBe("12345678901234567890123456789012345678");
    expect(button("Start debugging").disabled).toBe(false);
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params[0].typedValue).toEqual({ kind: "object", value: { type: reference, constructorId: "user-1", arguments: [{ name: "N", state: "value", value: { kind: "number", value: "12345678901234567890123456789012345678" } }] } });
  });

  it("retains an outdated object draft and lets the user repair renamed or retyped constructor parameters", async () => {
    const selected = compositeCandidate();
    const reference = { owner: "S", packageName: null, typeName: "T" };
    selected.parameters[0]!.typeName = "T";
    selected.parameters[0]!.typeSubname = null;
    selected.signature.typeBindings = [{ sequence: 1, reference }];
    selected.signature.typeGraph = {
      versions: [],
      nodes: [
        { reference, definition: { TYPECODE: "OBJECT", FINAL: "YES", INSTANTIABLE: "YES" }, attributes: [], collections: [], constructorCalls: { state: "resolved", constructors: [{ id: "user-1", origin: "user", parameters: [{ name: "N", type: { ATTR_TYPE_NAME: "NUMBER" }, defaulted: false }] }] } },
      ],
    };
    inspection.targetPreview!.candidates = [selected];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    (document.querySelector('input[aria-label="X: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="X: Constructor"]')!;
    select.value = "user-1";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    input("X.N", "4");
    await nextTick();
    const refreshed = JSON.parse(JSON.stringify(selected)) as typeof selected;
    refreshed.signature.typeGraph!.nodes[0]!.constructorCalls!.constructors[0]!.parameters[0]!.name = "RENAMED";
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [refreshed] } };
    button("Refresh preview").click();
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X.RENAMED"]')).not.toBeNull());
    expect(document.body.textContent).toContain("N");
    input("X.RENAMED", "9");
    await nextTick();
    await nextTick();
    expect(button("Start debugging").disabled).toBe(true);
    button("Remove").click();
    await nextTick();
    expect(button("Start debugging").disabled).toBe(false);
    const retyped = JSON.parse(JSON.stringify(refreshed)) as typeof selected;
    retyped.signature.typeGraph!.nodes[0]!.constructorCalls!.constructors[0]!.parameters[0]!.type.ATTR_TYPE_NAME = "VARCHAR2";
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [retyped] } };
    button("Refresh preview").click();
    await vi.waitFor(() => expect(document.querySelector('button[aria-label="X.RENAMED: Clear"]')).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.RENAMED"]')!.value).toBe("9");
    (document.querySelector('button[aria-label="X.RENAMED: Clear"]') as HTMLButtonElement).click();
    await nextTick();
    input("X.RENAMED", "updated");
    await nextTick();
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params[0].typedValue.value.arguments).toEqual([{ name: "RENAMED", state: "value", value: { kind: "text", value: "updated" } }]);
  });

  it("chooses a frozen subtype without rewriting the declared formal and keeps type-scoped constructor drafts", async () => {
    const selected = compositeCandidate();
    const base = { owner: "S", packageName: null, typeName: "BASE" };
    const sub = { owner: "S", packageName: null, typeName: "SUB" };
    selected.parameters[0]!.typeName = "BASE";
    selected.parameters[0]!.typeSubname = null;
    selected.signature.typeBindings = [{ sequence: 1, reference: base }];
    selected.signature.typeGraph = {
      versions: [],
      nodes: [
        {
          reference: base,
          definition: { TYPECODE: "OBJECT", FINAL: "NO", INSTANTIABLE: "YES" },
          attributes: [],
          collections: [],
          objectAccess: { state: "type_only_verified" },
          constructorCalls: { state: "resolved", constructors: [{ id: "user-1", origin: "user", parameters: [{ name: "N", type: { ATTR_TYPE_NAME: "NUMBER" }, defaulted: false }] }] },
        },
        {
          reference: sub,
          definition: { TYPECODE: "OBJECT", FINAL: "YES", INSTANTIABLE: "YES", SUPERTYPE_OWNER: "S", SUPERTYPE_NAME: "BASE" },
          attributes: [],
          collections: [],
          objectAccess: { state: "type_only_verified" },
          constructorCalls: {
            state: "resolved",
            constructors: [
              {
                id: "user-1",
                origin: "user",
                parameters: [
                  { name: "N", type: { ATTR_TYPE_NAME: "NUMBER" }, defaulted: false },
                  { name: "T", type: { ATTR_TYPE_NAME: "VARCHAR2" }, defaulted: false },
                ],
              },
            ],
          },
        },
      ],
    };
    inspection.targetPreview!.candidates = [JSON.parse(JSON.stringify(selected, (key, value) => (key === "packageName" && value === null ? undefined : value)))];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    const nullBox = () => document.querySelector<HTMLInputElement>('input[aria-label="X: SQL NULL"]')!;
    nullBox().click();
    await nextTick();
    const chooseConstructor = async () => {
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="X: Constructor"]')!;
      select.value = "user-1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
    };
    const chooseType = async (name: string) => {
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="X: Type"]')!;
      select.value = [...select.options].find((option) => option.textContent === `S.${name}`)!.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
    };
    await chooseConstructor();
    input("X.N", "12345678901234567890123456789012345678");
    await nextTick();
    await chooseType("SUB");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.N"]')).toBeNull();
    await chooseConstructor();
    input("X.N", "19");
    await nextTick();
    input("X.T", "子类型😀");
    await nextTick();
    await chooseType("BASE");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.N"]')!.value).toBe("12345678901234567890123456789012345678");
    await chooseType("SUB");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.N"]')!.value).toBe("19");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.T"]')!.value).toBe("子类型😀");
    nullBox().click();
    await nextTick();
    nullBox().click();
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.N"]')!.value).toBe("19");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    const request = calls.find((call) => call.path === "start")!.body.target;
    expect(request.params[0].typedValue.value.type).toEqual(sub);
    expect(request.targetSignature.typeBindings[0].reference.typeName).toBe("BASE");
    expect(Object.hasOwn(request.targetSignature.typeBindings[0].reference, "packageName")).toBe(false);
  });

  it("blocks duplicate sparse indexes locally and preserves the structured draft after a rejected start", async () => {
    inspection.targetPreview!.candidates = [compositeCandidate()];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X.ITEMS: Set value"]')).not.toBeNull());
    (document.querySelector('input[aria-label="X.ITEMS: Set value"]') as HTMLInputElement).click();
    await nextTick();
    button("Add entry").click();
    await nextTick();
    input("X.ITEMS[1]: Index", "-2");
    await nextTick();
    input("X.ITEMS[-2]", "7");
    button("Add entry").click();
    await nextTick();
    input("X.ITEMS[2]: Index", "-2");
    await nextTick();
    const values = [...document.querySelectorAll<HTMLInputElement>('input[aria-label="X.ITEMS[-2]"]')];
    values[1]!.value = "8";
    values[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(button("Start debugging").disabled).toBe(true);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    input("X.ITEMS[2]: Index", "100");
    await nextTick();
    rejectStart = true;
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Refresh the stale target preview"));
    expect(usePlDebugStore().workspaceTarget).not.toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.ITEMS[-2]"]')!.value).toBe("7");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X.ITEMS[100]"]')!.value).toBe("8");
    expect(tab.open).toHaveBeenCalled();
  });

  it("restores collection and scalar drafts when SQL NULL is switched off", async () => {
    inspection.targetPreview!.candidates = [compositeCandidate(true)];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    button("Add entry").click();
    await nextTick();
    input("X[1]", "12345678901234567890123456789012345678");
    await nextTick();
    (document.querySelector('input[aria-label="X[1]: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    (document.querySelector('input[aria-label="X[1]: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X[1]"]')!.value).toBe("12345678901234567890123456789012345678");
    (document.querySelector('input[aria-label="X: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    (document.querySelector('input[aria-label="X: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="X[1]"]')!.value).toBe("12345678901234567890123456789012345678");
  });

  it.each([false, true])("distinguishes empty and atomic NULL collections (%s)", async (isNull) => {
    inspection.targetPreview!.candidates = [compositeCandidate(true)];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    if (isNull) (document.querySelector('input[aria-label="X: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params[0].typedValue).toEqual({ kind: "collection", value: isNull ? null : [] });
  });

  it.each(["CLOB", "NCLOB", "BLOB", "RAW"].flatMap((type) => ["value", "empty", "null", "default"].map((state) => [type, state])))("submits %s %s without conflating empty, NULL and omitted input", async (type, state) => {
    const argument = { ...candidate().parameters[0]!, name: "L", type, defaulted: "Y" };
    inspection.targetPreview!.candidates = [
      { ...candidate(), parameters: [argument], signature: { ...candidate().signature, arguments: [argument], signatureVersion: 2, metadataPreparation: "type_only", argumentDetails: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } } },
    ];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => {
      const field = document.querySelector('select[aria-label="L: Input mode"]');
      if (!field) throw new Error(`LOB input mode missing; locale=${i18n.global.locale.value}; labels=${JSON.stringify([...document.querySelectorAll("select")].map((element) => element.getAttribute("aria-label")))}; text=${document.body.textContent?.slice(-700)}`);
      expect(field).not.toBeNull();
    });
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="L: Input mode"]')!;
    select.value = state === "empty" ? "value" : state;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    const binary = type === "BLOB" || type === "RAW";
    const text = state === "empty" ? "" : binary ? "AAH/" : "中\n😀尾";
    if (state === "value" || state === "empty") {
      const field = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${binary ? "L: Base64" : "L"}"]`)!;
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    const hasValue = state === "value" || state === "empty";
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([
      { name: "L", mode: "IN", type, inputState: state === "empty" ? "value" : state, value: null, ...(hasValue ? { typedValue: binary ? { kind: type.toLowerCase(), value: { encoding: "base64", data: text } } : { kind: type.toLowerCase(), value: text } } : {}) },
    ]);
  });

  it.each(["BLOB", "RAW"])("preserves recursive %s binary drafts through NULL and submission", async (type) => {
    const selected = compositeCandidate(true);
    selected.signature.typeGraph!.nodes[1]!.collections[0]!.ELEM_TYPE_NAME = type;
    inspection.targetPreview!.candidates = [selected];
    await launchPlDebug({ ...target, databaseType: "oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    button("Add entry").click();
    await nextTick();
    const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="X[1]: Base64"]')!;
    field.value = "AAH/";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    (document.querySelector('input[aria-label="X[1]: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    (document.querySelector('input[aria-label="X[1]: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="X[1]: Base64"]')!.value).toBe("AAH/");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params[0].typedValue).toEqual({ kind: "collection", value: [{ index: "1", value: { kind: type.toLowerCase(), value: { encoding: "base64", data: "AAH/" } } }] });
  });

  it.each(["TIMESTAMP WITH TZ", "TIMESTAMP WITH LOCAL TZ"])("preserves recursive %s drafts through NULL and the public launch request", async (type) => {
    const selected = compositeCandidate(true);
    selected.signature.typeGraph!.nodes[1]!.collections[0]!.ELEM_TYPE_NAME = type;
    inspection.targetPreview!.candidates = [selected];
    await launchPlDebug({ ...target, databaseType: "oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="X: SQL NULL"]')).not.toBeNull());
    button("Add entry").click();
    await nextTick();
    const tz = type === "TIMESTAMP WITH TZ";
    if (tz) {
      input("X[1]: Local time", "2024-11-03T01:30:00.123456789");
      input("X[1]: UTC offset", "-04:00");
      input("X[1]: Region (optional)", "America/New_York");
    } else input("X[1]", "2024-11-03T05:30:00.123456789Z");
    await nextTick();
    (document.querySelector('input[aria-label="X[1]: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    (document.querySelector('input[aria-label="X[1]: SQL NULL"]') as HTMLInputElement).click();
    await nextTick();
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params[0].typedValue).toEqual({
      kind: "collection",
      value: [{ index: "1", value: tz ? { kind: "timestamp_tz", value: { local: "2024-11-03T01:30:00.123456789", offset: "-04:00", region: "America/New_York" } } : { kind: "timestamp_ltz", value: { instant: "2024-11-03T05:30:00.123456789Z" } } }],
    });
  });

  it.each([
    ["timestamp_tz", "value"],
    ["timestamp_tz", "null"],
    ["timestamp_tz", "default"],
    ["timestamp_ltz", "value"],
    ["timestamp_ltz", "null"],
    ["timestamp_ltz", "default"],
    ["timestamp_tz", "value", "TIMESTAMP WITH TZ"],
    ["timestamp_ltz", "value", "TIMESTAMP WITH LOCAL TZ"],
  ])("submits structured %s input in %s mode without a mixed legacy payload", async (kind, state, dictionaryType) => {
    const type = dictionaryType ?? (kind === "timestamp_tz" ? "TIMESTAMP WITH TIME ZONE" : "TIMESTAMP WITH LOCAL TIME ZONE");
    const argument = { ...candidate().parameters[0]!, name: "Z", type, defaulted: "Y" };
    inspection.targetPreview!.candidates = [
      { ...candidate(), parameters: [argument], signature: { ...candidate().signature, arguments: [argument], signatureVersion: 2, metadataPreparation: "type_only", argumentDetails: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } } },
    ];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('select[aria-label="Z: Input mode"]')).not.toBeNull());
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Z: Input mode"]')!;
    select.value = state;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    const value = kind === "timestamp_tz" ? { local: "2024-11-03T01:30:00.123456789", offset: "-04:00", region: "America/New_York" } : { instant: "2024-11-03T05:30:00.123456789Z" };
    if (state === "value") {
      if (kind === "timestamp_tz") {
        input("Z: local", value.local!);
        input("Z: offset", value.offset!);
        input("Z: region", value.region!);
      } else input("Z: instant", value.instant!);
    }
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([{ name: "Z", mode: "IN", type, inputState: state, value: null, ...(state === "value" ? { typedValue: { kind, value } } : {}) }]);
    expect(calls.find((call) => call.path === "start")!.body.target.metadataPreparation).toBe("type_only");
  });

  it.each(["BINARY_FLOAT", "BINARY_DOUBLE"])("preserves %s hexadecimal input without JavaScript numeric conversion", async (type) => {
    const argument = { ...candidate().parameters[0]!, name: "F", type };
    inspection.targetPreview!.candidates = [
      { ...candidate(), parameters: [argument], signature: { ...candidate().signature, arguments: [argument], signatureVersion: 2, metadataPreparation: "type_only", argumentDetails: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } } },
    ];
    await launchPlDebug(target);
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="F"]')).not.toBeNull());
    await nextTick();
    input("F", "1.25");
    expect(button("Start debugging").disabled).toBe(true);
    const text = type === "BINARY_FLOAT" ? "ff800000" : "fff0000000000000";
    input("F", text);
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([{ name: "F", mode: "IN", type, inputState: "value", value: null, typedValue: { kind: type.toLowerCase(), value: text } }]);
  });

  it.each(["NCHAR", "NVARCHAR2", "INTERVAL YEAR TO MONTH", "INTERVAL DAY TO SECOND"])("submits %s using the versioned text codec", async (type) => {
    const argument = { ...candidate().parameters[0]!, name: "N", type };
    inspection.targetPreview!.candidates = [
      { ...candidate(), parameters: [argument], signature: { ...candidate().signature, arguments: [argument], signatureVersion: 2, metadataPreparation: "type_only", argumentDetails: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } } },
    ];
    await launchPlDebug(target);
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="N"]')).not.toBeNull());
    const text = type === "INTERVAL YEAR TO MONTH" ? "+123456789-11" : type === "INTERVAL DAY TO SECOND" ? "-123456789 23:59:59.123456789" : "中文🙂  ";
    input("N", text);
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([{ name: "N", mode: "IN", type, inputState: "value", value: null, typedValue: { kind: "text", value: text } }]);
  });

  it.each(["DATE", "TIMESTAMP"])("transmits a %s wall-clock string without parsing it in the browser timezone", async (type) => {
    const text = type === "DATE" ? "2024-02-29T12:34:56" : "1969-12-31T23:59:59.876543211";
    const date = { ...candidate().parameters[0]!, name: "D", type };
    const selected = { ...candidate(), parameters: [date], signature: { ...candidate().signature, arguments: [date], signatureVersion: 2 as const, metadataPreparation: "type_only" as const, argumentDetails: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } } };
    inspection.targetPreview!.candidates = [selected];
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="D"]')).not.toBeNull());
    expect(document.querySelector<HTMLInputElement>('input[aria-label="D"]')!.placeholder).toBe(type === "DATE" ? "YYYY-MM-DDTHH:mm:ss" : "YYYY-MM-DDTHH:mm:ss.fffffffff");
    input("D", text);
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([{ name: "D", mode: "IN", type, inputState: "value", value: null, typedValue: { kind: type === "DATE" ? "date" : "timestamp", value: text } }]);
  });

  it.each(["false", "true", "null"])("loads versioned parameter types only on request and submits boolean %s after confirmation", async (value) => {
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="N"]')).not.toBeNull());
    expect(calls.find((call) => call.path === "inspect")!.body.target.metadataPreparation).toBeUndefined();
    const boolean = { ...candidate().parameters[0]!, name: "B", type: "PL/SQL BOOLEAN" };
    inspection = {
      ...inspection,
      targetPreview: {
        schema: target.schema,
        state: "available",
        candidates: [
          {
            ...candidate(),
            parameters: [boolean],
            signature: { ...candidate().signature, arguments: [boolean], signatureVersion: 2, metadataPreparation: "type_only", argumentDetails: [], typeGraph: { nodes: [], versions: [] }, targetVersion: { objects: [], source: [] } },
          },
        ],
      },
    };
    button("Load parameter types").click();
    await vi.waitFor(() => expect(document.querySelector('select[aria-label="B"]')).not.toBeNull());
    expect(calls.filter((call) => call.path === "inspect").at(-1)!.body.target.metadataPreparation).toBe("type_only");
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    const select = document.querySelector<HTMLSelectElement>(value === "null" ? 'select[aria-label="B: Input mode"]' : 'select[aria-label="B"]')!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")!.body.target.params).toEqual([{ name: "B", mode: "IN", type: "PL/SQL BOOLEAN", inputState: value === "null" ? "null" : "value", value: null, ...(value === "null" ? {} : { typedValue: { kind: "boolean", value: value === "true" } }) }]);
  });

  it("waits for an accepted start to finish without reporting an unknown execution or starting twice", async () => {
    const boundary = fetchMock.getMockImplementation()!;
    let receiptReads = 0;
    fetchMock.mockImplementation(async (url: string, options: RequestInit) => {
      const response = await boundary(url, options);
      if (url.endsWith("/start") || (url.endsWith("/operation") && ++receiptReads === 1)) {
        const receipt = await response.json();
        return new Response(JSON.stringify({ ...receipt, state: "running", result: null }), { status: 200 });
      }
      if (url.endsWith("/status") && receiptReads < 2) return new Response(JSON.stringify({ ...snapshot, state: "starting", startState: "running" }), { status: 200 });
      return response;
    });
    await openNamed();
    input("N", "7");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(document.body.textContent).not.toContain("The original debug start is not confirmed");
    expect(calls.filter((call) => call.path === "start")).toHaveLength(1);
    expect(receiptReads).toBeGreaterThanOrEqual(2);
    expect(usePlDebugStore().pendingStart).toBeNull();
  });

  it("restores the original unconfirmed start before opening its workspace without another start", async () => {
    unconfirmedStart = true;
    await openNamed();
    input("N", "7");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("The original debug start is not confirmed"));
    const store = usePlDebugStore();
    expect(store.pendingStart).not.toBeNull();
    expect(button("Start debugging").disabled).toBe(true);
    const operationId = calls.find((call) => call.path === "start")!.body.operationId;
    receipts.get(operationId)!.state = "succeeded";
    snapshot.state = "paused";
    snapshot.startState = "succeeded";
    const reads = calls.filter((call) => call.path === "operation").length;
    button("Restore original session").click();
    await vi.waitFor(() => expect(store.pendingStart).toBeNull());
    expect(calls.filter((call) => call.path === "operation").length).toBeGreaterThan(reads);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(1);
    expect(tab.open).toHaveBeenCalledTimes(1);
    expect(store.workspaceTarget).not.toBeNull();
  });

  it("retains the original identity and parameter draft when recovery cannot read its receipt", async () => {
    unconfirmedStart = true;
    await openNamed();
    input("N", "7");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("The original debug start is not confirmed"));
    const store = usePlDebugStore();
    const original = { ...store.pendingStart! };
    const boundary = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: RequestInit) => {
      if (url.endsWith("/operation")) throw new Error("Original receipt temporarily unavailable");
      return boundary(url, options);
    });
    button("Restore original session").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Original receipt temporarily unavailable"));
    expect(store.pendingStart).toEqual(original);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')!.value).toBe("7");
    expect(button("Start debugging").disabled).toBe(true);
    expect(button("Restore original session").disabled).toBe(false);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(1);
    expect(tab.open).toHaveBeenCalled();
    expect(store.workspaceTarget).not.toBeNull();
  });

  it("keeps exact signature, native parameter names and decimal text through explicit confirmation", async () => {
    const prepared = candidate();
    const expression = "APP.DEFAULT_SETTINGS.CURRENT_NAME()";
    prepared.parameters = prepared.parameters.map((param) => (param.name === "T" ? { ...param, defaultExpression: expression } : param));
    inspection.targetPreview!.candidates = [prepared];
    await openNamed();
    expect(document.querySelector("code")?.textContent).toBe(expression);
    expect(calls.find((call) => call.path === "inspect")?.body).toMatchObject({ connectionId: "conn", database: "APP", target: { schema: target.schema, objectName: target.objectName, packageName: target.packageName, objectType: "PROCEDURE" } });
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    input("N", "9007199254740993.123456789");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.some((call) => call.path === "inspect" && call.body.target?.metadataPreparation === "debug_compile")).toBe(true);
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(0);
    expect(JSON.stringify(calls.find((call) => call.path === "start")?.body)).not.toContain(expression);
    expect(calls.find((call) => call.path === "start")?.body).toMatchObject({
      expectedConnectionRevision: "epoch:5",
      riskAccepted: true,
      target: {
        targetSignature: candidate().signature,
        params: [
          { name: "N", inputState: "value", value: "9007199254740993.123456789" },
          { name: "T", inputState: "default", value: null },
          { name: "R", mode: "OUT", value: null },
        ],
      },
    });
  });

  it("requires an overload choice and preserves independent drafts when switching", async () => {
    const first = candidate();
    const second = candidate(8);
    first.parameters = first.parameters.map((param) => (param.name === "T" ? { ...param, defaultExpression: "'for the first overload'" } : param));
    second.parameters = second.parameters.map((param) => (param.name === "T" ? { ...param, defaultExpression: "'for the second overload'" } : param));
    inspection.targetPreview!.candidates = [first, second];
    await launchPlDebug(target);
    await vi.waitFor(() => expect(document.querySelector('select[aria-label="Routine signature"]')?.children).toHaveLength(3));
    expect(document.querySelector('input[aria-label="N"]')).toBeNull();
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Routine signature"]')!;
    const choose = async (value: string) => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await nextTick();
    };
    await choose("0");
    expect(document.querySelector("code")?.textContent).toBe("'for the first overload'");
    input("N", "42");
    await nextTick();
    await choose("1");
    expect(document.querySelector("code")?.textContent).toBe("'for the second overload'");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')!.value).toBe("");
    await choose("0");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')!.value).toBe("42");
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [candidate(), second] } };
    button("Refresh preview").click();
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')?.value).toBe("42"));
    expect(document.querySelector("code")).toBeNull();
    expect(calls.some((call) => call.path === "start")).toBe(false);
  });

  it("does not execute an anonymous editor block before explicit confirmation", async () => {
    const source = "\nBEGIN\n  NULL;\nEND;\n/";
    await launchPlDebugAnonymous({ ...target, selectedText: source, documentText: "SELECT 1" });
    expect(usePlDebugStore().workspaceTarget?.source).toBe(source.replace(/\n\/$/, ""));
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")?.body.target.objectType).toBe("ANONYMOUS");
  });

  it("preserves inputs on a conclusive stale-preview rejection", async () => {
    await openNamed();
    input("N", "7");
    rejectStart = true;
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Refresh the stale target preview"));
    expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')!.value).toBe("7");
    expect(usePlDebugStore().pendingStart).toBeNull();
    expect(tab.open).toHaveBeenCalled();
  });

  it("keeps a named source draft and refuses to start the old saved program", async () => {
    tab.drafts.push({ id: "source", connectionId: "conn", database: "APP", sql: "unsaved package body", originalSql: "saved package body", objectSource: { name: target.packageName, schema: target.schema, objectType: "PACKAGE BODY" } });
    expect(await launchPlDebug({ ...target, sourceTabId: "source" })).toBe(true);
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="N"]')).not.toBeNull());
    expect(button("Start debugging").disabled).toBe(true);
    expect(tab.drafts[0]?.sql).toBe("unsaved package body");
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
  });

  it.each([
    { label: "scratch SQL", externalSqlPath: undefined },
    { label: "external SQL file", externalSqlPath: "D:/drafts/p_demo.sql" },
  ])("never starts a database procedure in place of an unverified $label editor declaration", async ({ externalSqlPath }) => {
    const documentText = "CREATE OR REPLACE PROCEDURE APP.P_DEMO AS BEGIN NULL; END;";
    inspection.targetPreview = { schema: "APP", state: "available", candidates: [{ ...candidate(), signature: { ...candidate().signature, schema: "APP", objectName: "P_DEMO", packageName: null } }] };
    tab.drafts.push({ id: "source", connectionId: "conn", database: "APP", sql: documentText, originalSql: "", externalSqlPath });
    expect(await launchPlDebugFromEditor({ ...target, schema: "APP", documentText, tabId: "source", selection: { from: 0, to: 0, head: 0 } })).toBe(true);
    await vi.waitFor(() => expect(document.querySelector('input[aria-label="N"]')).not.toBeNull());
    expect(usePlDebugStore().workspaceTarget).toMatchObject({ sourceTabId: "source", editorSource: documentText, objectName: "P_DEMO" });
    expect(button("Start debugging").disabled).toBe(true);
    button("Start debugging").click();
    expect(guard.run).not.toHaveBeenCalled();
    expect(calls.some((call) => call.path === "start")).toBe(false);
  });

  it("stops the original workspace launch when the bound editor source is cleared", async () => {
    const documentText = "CREATE OR REPLACE PROCEDURE APP.P_DEMO AS BEGIN NULL; END;";
    inspection.targetPreview = { schema: "APP", state: "available", candidates: [{ ...candidate(), signature: { ...candidate().signature, schema: "APP", objectName: "P_DEMO", packageName: null } }] };
    tab.drafts.push({ id: "source", connectionId: "conn", database: "APP", sql: documentText, originalSql: documentText, objectSource: { name: "P_DEMO", schema: "APP", objectType: "PROCEDURE" } });
    expect(await launchPlDebugFromEditor({ ...target, schema: "APP", documentText, tabId: "source", selection: { from: 0, to: 0, head: 0 } })).toBe(true);
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    tab.drafts[0]!.sql = " \n";
    await nextTick();
    expect(button("Start debugging").disabled).toBe(true);
    button("Start debugging").click();
    expect(calls.some((call) => call.path === "start")).toBe(false);
  });

  it.each([
    { objectType: "PROCEDURE", name: "P_DEMO", packageName: null, documentText: "CREATE OR REPLACE PROCEDURE APP.P_DEMO AS BEGIN NULL; END;", selectedName: "" },
    { objectType: "PACKAGE_BODY", name: "PKG", packageName: "PKG", documentText: "CREATE OR REPLACE PACKAGE BODY APP.PKG AS PROCEDURE P_DEMO AS BEGIN NULL; END; END PKG;", selectedName: "P_DEMO" },
  ])("starts a clean SQL document only after matching the current $objectType source", async ({ objectType, name, packageName, documentText, selectedName }) => {
    inspection.targetPreview = { schema: "APP", state: "available", candidates: [{ ...candidate(), signature: { ...candidate().signature, schema: "APP", objectName: "P_DEMO", packageName } }] };
    savedSource.read.mockResolvedValue({ schema: "APP", name, object_type: objectType, source: documentText.replace(/^CREATE OR REPLACE /, "") });
    savedSource.editable.mockResolvedValue(documentText);
    const editorText = documentText + "\r\n/";
    tab.drafts.push({ id: "source", connectionId: "conn", database: "APP", sql: editorText, originalSql: editorText, externalSqlPath: "D:/drafts/p_demo.sql" });
    const from = selectedName ? editorText.indexOf(selectedName) : 0;
    await launchPlDebugFromEditor({ ...target, schema: "APP", documentText: editorText, tabId: "source", selection: { from, to: from + selectedName.length, head: from } });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    expect(savedSource.read).not.toHaveBeenCalled();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(savedSource.read).toHaveBeenCalledExactlyOnceWith("conn", "APP", "APP", name, objectType, undefined, undefined, { identityMode: "exact" });
    expect(calls.find((call) => call.path === "start")?.body.target).toMatchObject({ schema: "APP", objectName: "P_DEMO" });
  });

  it("keeps differently saved database text out of execution even when the SQL file is clean", async () => {
    const documentText = "CREATE OR REPLACE PROCEDURE APP.P_DEMO AS BEGIN NULL; END;";
    inspection.targetPreview = { schema: "APP", state: "available", candidates: [{ ...candidate(), signature: { ...candidate().signature, schema: "APP", objectName: "P_DEMO", packageName: null } }] };
    const installed = documentText.replace("NULL;", "GET_REPORT;");
    savedSource.read.mockResolvedValue({ schema: "APP", name: "P_DEMO", object_type: "PROCEDURE", source: installed });
    savedSource.editable.mockResolvedValue(installed);
    tab.drafts.push({ id: "source", connectionId: "conn", database: "APP", sql: documentText, originalSql: documentText });
    await launchPlDebugFromEditor({ ...target, schema: "APP", documentText, tabId: "source", selection: { from: 0, to: 0, head: 0 } });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().error).toBeTruthy());
    expect(savedSource.read).toHaveBeenCalledTimes(1);
    expect(calls.some((call) => call.path === "start")).toBe(false);
  });

  it("ignores a matching source received after the initiating editor changes", async () => {
    const documentText = "CREATE OR REPLACE PROCEDURE APP.P_DEMO AS BEGIN NULL; END;";
    inspection.targetPreview = { schema: "APP", state: "available", candidates: [{ ...candidate(), signature: { ...candidate().signature, schema: "APP", objectName: "P_DEMO", packageName: null } }] };
    let release!: () => void;
    savedSource.read.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ schema: "APP", name: "P_DEMO", object_type: "PROCEDURE", source: documentText });
        }),
    );
    tab.drafts.push({ id: "source", connectionId: "conn", database: "APP", sql: documentText, originalSql: documentText });
    await launchPlDebugFromEditor({ ...target, schema: "APP", documentText, tabId: "source", selection: { from: 0, to: 0, head: 0 } });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    tab.drafts[0]!.sql = "";
    release();
    await vi.waitFor(() => expect(usePlDebugStore().error).toContain("confirm the new preview"));
    expect(calls.some((call) => call.path === "start")).toBe(false);
  });

  it("retains a matching signature draft across refreshed metadata without dispatching", async () => {
    await openNamed();
    input("N", "123.0000000000000000001");
    await nextTick();
    button("Refresh preview").click();
    await vi.waitFor(() => expect(calls.filter((call) => call.path === "inspect")).toHaveLength(2));
    await vi.waitFor(() => expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')?.value).toBe("123.0000000000000000001"));
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
  });

  it("keeps SQL NULL distinct from the literal text NULL", async () => {
    await openNamed();
    const mode = document.querySelector<HTMLSelectElement>('select[aria-label="N: Input mode"]')!;
    mode.value = "null";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
    const textMode = document.querySelector<HTMLSelectElement>('select[aria-label="T: Input mode"]')!;
    textMode.value = "value";
    textMode.dispatchEvent(new Event("change", { bubbles: true }));
    await nextTick();
    input("T", "NULL");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")?.body.target.params).toMatchObject([
      { name: "N", inputState: "null", value: null },
      { name: "T", inputState: "value", value: "NULL" },
      { name: "R", mode: "OUT" },
    ]);
  });

  it("does not replace an active debugger's capabilities with another connection preview", async () => {
    await openNamed();
    input("N", "7");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    const store = usePlDebugStore();
    expect(store.probe?.supported).toBe(true);
    inspection = { ...inspection, capabilities: { supported: false, reason: "Other engine lacks debugging" } };
    expect(await launchPlDebug({ ...target, connectionId: "other" })).toBe(false);
    expect(calls.some((call) => call.path === "inspect" && call.body.connectionId === "other")).toBe(false);
    expect(store.probe?.supported).toBe(true);
    expect(store.sessionRef?.connectionId).toBe("conn");
  });

  it("rejects a target change during production confirmation without dispatch", async () => {
    await openNamed();
    let release!: () => Promise<unknown>;
    guard.run.mockImplementation(
      (options: { execute: () => Promise<unknown> }) =>
        new Promise((resolve, reject) => {
          release = () => options.execute().then(resolve, reject);
        }),
    );
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await launchPlDebug({ ...target, objectName: "Another" });
    await nextTick();
    await release();
    await vi.waitFor(() => expect(calls.filter((call) => call.path === "start")).toHaveLength(0));
    expect(tab.open).toHaveBeenCalled();
  });

  it("confirms the inspected production owner even when the debugger tab belongs to DEV", async () => {
    settings.productionDatabases = ["PROD"];
    inspection.targetPreview = { schema: "PROD", state: "available", candidates: [{ ...candidate(), signature: { ...candidate().signature, schema: "PROD" } }] };
    guard.run.mockImplementation((options: { database: string; reviewText: string; execute: (confirmed: boolean) => Promise<unknown> }) => {
      expect(options.database).toBe("PROD");
      expect(options.reviewText).toContain("PROD");
      return options.execute(true);
    });
    await launchPlDebug({ ...target, database: "DEV", schema: undefined });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.find((call) => call.path === "start")?.body).toMatchObject({ database: "DEV", productionConfirmed: true, target: { schema: "PROD" } });
  });

  it("rejects production approval if the connection settings change while the review is pending", async () => {
    await openNamed();
    let release!: () => Promise<unknown>;
    guard.run.mockImplementation(
      (options: { execute: (confirmed: boolean) => Promise<unknown> }) =>
        new Promise((resolve, reject) => {
          release = () => options.execute(true).then(resolve, reject);
        }),
    );
    button("Start debugging").click();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    settings.productionDatabases = ["APP"];
    await release();
    await vi.waitFor(() => expect(document.body.textContent).toContain("confirm the new preview"));
    expect(calls.some((call) => call.path === "start")).toBe(false);
  });

  it("keeps unsupported parameter metadata visible without claiming engine incompatibility", async () => {
    inspection.targetPreview!.candidates[0].parameterTransport = "not_implemented";
    inspection.targetPreview!.candidates[0].message = "DATE transport is not yet implemented";
    await openNamed();
    expect(document.body.textContent).toContain("DATE transport is not yet implemented");
    expect(button("Start debugging").disabled).toBe(true);
  });

  it("previews exact package DDL without writes and retains drafts when cancelled", async () => {
    await openNamed();
    input("N", "123.45");
    button("Preview debug compilation").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('ALTER PACKAGE "Mixed""Owner"." A Pkg " COMPILE DEBUG BODY REUSE SETTINGS'));
    expect(document.body.textContent).toContain("entire PACKAGE BODY");
    expect(document.body.textContent).toContain("implicitly commit");
    expect([...document.querySelectorAll("button")].some((element) => element.textContent?.trim() === "Compile debug information")).toBe(false);
    expect(document.body.textContent).not.toContain("I confirm this object");
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(0);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')!.value).toBe("123.45");
  });

  it("compiles only from Start, preserves INVALID diagnostics and drafts, and never starts the target", async () => {
    preparationState = "requires_compile";
    await openNamed();
    input("N", "987.654");
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("PLS-00201: missing name"));
    expect(document.querySelector<HTMLInputElement>('input[aria-label="N"]')!.value).toBe("987.654");
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(1);
    expect(calls.find((call) => call.path === "compile")?.body.productionConfirmed).toBe(false);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    expect(tab.open).toHaveBeenCalled();
    button("Edit source").click();
    expect(tab.source).toHaveBeenCalledWith(expect.objectContaining({ schema: target.schema, initialEditing: true, request: { name: target.packageName, objectType: "PACKAGE_BODY" } }));
  });

  it.each(["requires_compile", "unknown"] as const)("starts once after verified compilation and refreshed parameters for %s settings", async (state) => {
    preparationState = state;
    compileStatus = "VALID";
    await launchPlDebug({ ...target, databaseType: state === "unknown" ? "oceanbase-oracle" : "oracle" });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    input("N", "123.45");
    await nextTick();
    const start = button("Start debugging");
    expect(calls.filter((call) => call.path === "compile" || call.path === "start")).toHaveLength(0);
    start.click();
    start.click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.filter((call) => call.path === "compile" || call.path === "start").map((call) => call.path)).toEqual(["compile", "start"]);
    const compiled = calls.findIndex((call) => call.path === "compile");
    const started = calls.findIndex((call) => call.path === "start");
    expect(calls.slice(compiled + 1, started).filter((call) => call.path === "compile-status")).toHaveLength(1);
    expect(calls.slice(compiled + 1, started).some((call) => call.path === "inspect" && call.body.target?.metadataPreparation !== "debug_compile")).toBe(true);
    expect(calls[started]?.body.target.params[0]).toMatchObject({ inputState: "value", value: "123.45" });
  });

  it.each(["compile preview", "typed reinspection"] as const)("rejects a different frozen source from the %s before confirmation or compilation", async (changedRead) => {
    preparationState = "requires_compile";
    compileStatus = "VALID";
    await openNamed();
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [frozenCandidate("original")] } };
    button("Load parameter types").click();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Load parameter types"));
    if (changedRead === "compile preview") compileDefinition = "replacement";
    else inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [frozenCandidate("replacement")] } };
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("objects.sourceIdentityChanged")));
    expect(calls.filter((call) => call.path === "inspect" && call.body.target?.metadataPreparation === "type_only")).toHaveLength(2);
    expect(calls.filter((call) => call.path === "compile" || call.path === "start")).toHaveLength(0);
    expect(guard.run).not.toHaveBeenCalled();
  });

  it("compiles and starts the same verified frozen package source", async () => {
    preparationState = "requires_compile";
    compileStatus = "VALID";
    await openNamed();
    inspection = { ...inspection, targetPreview: { ...inspection.targetPreview!, candidates: [frozenCandidate("original")] } };
    button("Load parameter types").click();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Load parameter types"));
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    expect(calls.filter((call) => call.path === "compile" || call.path === "start").map((call) => call.path)).toEqual(["compile", "start"]);
  });

  it.each(["unconfirmed release", "changed Oracle source", "changed OceanBase source"] as const)("does not start after %s", async (failure) => {
    const oceanbase = failure === "changed OceanBase source";
    preparationState = oceanbase ? "unknown" : "requires_compile";
    compileStatus = "VALID";
    compileReleaseState = failure === "unconfirmed release" ? "unconfirmed" : "released";
    replaceDefinitionAfterCompile = failure !== "unconfirmed release";
    await launchPlDebug({ ...target, databaseType: oceanbase ? "oceanbase-oracle" : "oracle" });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    await vi.waitFor(() => expect(usePlDebugStore().compilationReceipt?.finished).toBe(true));
    await vi.waitFor(() => expect(document.body.textContent).toContain(replaceDefinitionAfterCompile ? "Cannot confirm debug information" : "Resource release is not yet confirmed"));
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(1);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
  });

  it("recovers a compilation's lost response by the original status endpoint without replay", async () => {
    preparationState = "requires_compile";
    await openNamed();
    loseCompilation = true;
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("compile response lost"));
    await usePlDebugStore().recoverCompilation();
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(1);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    expect(usePlDebugStore().compilationUnresolved).toBe(false);
  });

  it.each(["same version", "later ordinary compilation", "old Agent without proof"] as const)("recovers an OceanBase compilation with %s", async (version) => {
    preparationState = "unknown";
    compileStatus = "VALID";
    loseCompilation = true;
    oldCompilationAgent = version === "old Agent without proof";
    await launchPlDebug({ ...target, databaseType: "oceanbase-oracle" });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("compile response lost"));
    await usePlDebugStore().recoverCompilation();
    expect(calls.filter((call) => call.path === "compile" || call.path === "start").map((call) => call.path)).toEqual(["compile"]);
    laterCompilation = version === "later ordinary compilation";
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    button("Start debugging").click();
    if (version === "same version") {
      await vi.waitFor(() => expect(usePlDebugStore().status?.debugId).toBe("original"));
    } else {
      await vi.waitFor(() => expect(document.body.textContent).toContain("Cannot confirm debug information"));
    }
    expect(calls.filter((call) => call.path === "compile" || call.path === "start").map((call) => call.path)).toEqual(version === "same version" ? ["compile", "start"] : ["compile"]);
  });

  it("does not continue to Start when the original source becomes dirty after compile submission", async () => {
    preparationState = "requires_compile";
    compileStatus = "VALID";
    const installed = "CREATE OR REPLACE PACKAGE BODY example AS END;";
    tab.drafts.push({ id: "package-body", connectionId: "conn", database: "APP", sql: installed, originalSql: installed, objectSource: { schema: target.schema, name: target.packageName, objectType: "PACKAGE BODY" } });
    await openNamed();
    let release!: () => void;
    compileGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    button("Start debugging").click();
    await vi.waitFor(() => expect(calls.filter((call) => call.path === "compile")).toHaveLength(1));
    tab.drafts[0]!.sql = "modified during DDL";
    release();
    await vi.waitFor(() => expect(usePlDebugStore().compilationReceipt?.finished).toBe(true));
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    expect(tab.drafts[0]!.sql).toBe("modified during DDL");
    expect(button("Start debugging").disabled).toBe(true);
  });

  it("invalidates compilation confirmation when its target changes during production review", async () => {
    preparationState = "requires_compile";
    await openNamed();
    let release!: () => Promise<unknown>;
    guard.run.mockImplementation(
      (options: { execute: () => Promise<unknown> }) =>
        new Promise((resolve, reject) => {
          release = () => options.execute().then(resolve, reject);
        }),
    );
    button("Start debugging").click();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await launchPlDebug({ ...target, objectName: "Other" });
    await nextTick();
    await release();
    await vi.waitFor(() => expect(usePlDebugStore().compilationBusy).toBe(false));
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(0);
    expect(usePlDebugStore().compilationRef).toBeNull();
    expect(document.body.textContent).not.toContain("compilation preview changed");
  });

  it("checks an implicit compile target against the resolved schema's original source again after approval", async () => {
    preparationState = "requires_compile";
    settings.productionDatabases = [target.schema];
    const installed = "CREATE OR REPLACE PACKAGE BODY example AS END;";
    tab.drafts.push({ id: "package-body", connectionId: "conn", database: "DEV", sql: installed, originalSql: installed, objectSource: { schema: target.schema, name: target.packageName, objectType: "PACKAGE BODY" } });
    await launchPlDebug({ ...target, database: "DEV", schema: undefined });
    await vi.waitFor(() => expect(button("Start debugging").disabled).toBe(false));
    let release!: () => Promise<unknown>;
    guard.run.mockImplementationOnce((options: { database: string; execute: (approved: boolean) => Promise<unknown> }) => {
      expect(options.database).toBe(target.schema);
      return new Promise((resolve, reject) => {
        release = () => options.execute(true).then(resolve, reject);
      });
    });
    await nextTick();
    button("Start debugging").click();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    tab.drafts[0]!.sql = " \n";
    await release();
    await vi.waitFor(() => expect(document.body.textContent).toContain("compilation preview changed"));
    expect(calls.some((call) => call.path === "compile")).toBe(false);
    expect(button("Start debugging").disabled).toBe(true);
  });

  it("rereads current dictionary diagnostics separately from a retained DDL readback failure", async () => {
    preparationState = "requires_compile";
    await openNamed();
    compilationReadbackFailure = true;
    button("Start debugging").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("initial readback lost"));
    expect(document.body.textContent).toContain("initial readback lost");
    expect(usePlDebugStore().compilationReceipt?.ddlState).toBe("executed");
    expect(usePlDebugStore().compilationReceipt?.result?.readbackError).toBe("initial readback lost");
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(1);
    expect(calls.filter((call) => call.path === "start")).toHaveLength(0);
    const originalId = usePlDebugStore().compilationRef?.operationId;
    currentDiagnostic = "newer dictionary diagnostic";
    button("Preview debug compilation").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("newer dictionary diagnostic"));
    expect(document.body.textContent).toContain("Current dictionary readback");
    expect(usePlDebugStore().compilationRef?.operationId).toBe(originalId);
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(1);
  });

  it("does not query an original operation before its submission response or failure arrives", async () => {
    preparationState = "requires_compile";
    await openNamed();
    let release!: () => void;
    compileGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    button("Start debugging").click();
    await vi.waitFor(() => expect(calls.filter((call) => call.path === "compile")).toHaveLength(1));
    await nextTick();
    expect(calls.filter((call) => call.path === "compile-status")).toHaveLength(0);
    release();
    await vi.waitFor(() => expect(usePlDebugStore().compilationReceipt?.finished).toBe(true));
    expect(calls.filter((call) => call.path === "compile")).toHaveLength(1);
  });

  it("labels another target's retained compilation and does not refresh the current target from its result", async () => {
    const store = usePlDebugStore();
    store.compilationRef = { serverEpoch: "epoch", operationId: "previous-compilation", connectionId: "conn", clientSessionId: store.clientSessionId };
    compileResult = { ...store.compilationRef, target: { schema: target.schema, objectName: "Other.Package", objectType: "PACKAGE BODY" }, dispatched: true, ddlState: "executed", finished: true, releaseState: "released", error: null, cleanupError: null, result: { readback: { status: "VALID" } } };
    await openNamed();
    await vi.waitFor(() => expect(document.body.textContent).toContain(`${target.schema}.Other.Package`));
    expect(calls.filter((call) => call.path === "inspect" && call.body.target?.metadataPreparation === "debug_compile")).toHaveLength(0);
    expect(calls.filter((call) => call.path === "compile" || call.path === "start")).toHaveLength(0);
    expect(store.compilationReceipt?.target?.objectName).toBe("Other.Package");
  });
});
