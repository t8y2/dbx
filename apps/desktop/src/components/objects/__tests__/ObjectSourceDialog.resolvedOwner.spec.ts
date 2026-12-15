// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import ObjectSourceDialog from "../ObjectSourceDialog.vue";
import type { ConnectionConfig, ObjectSource } from "@/types/database";

// Oracle family reads can settle on a different dictionary owner than the one the tree asked for
// (quoted "qaup" vs QAUP). The dialog must show the DDL built from the object that was read and
// save against that same owner, never against the requested spelling.
const requestedOwner = "qaup";
const resolvedOwner = "QAUP";

const backend = vi.hoisted(() => ({
  getObjectSource: vi.fn(),
  executeQuery: vi.fn(),
  prepareOracleTriggerSql: vi.fn(),
  buildEditableObjectSource: vi.fn(),
  buildExecutableObjectSourceStatements: vi.fn(async (input) => [`-- owner:${input.schema}\n${input.source}`]),
  checkConnectionHealth: vi.fn(async () => undefined),
  loadSchemaCache: vi.fn(async () => null),
  saveSchemaCache: vi.fn(async () => undefined),
  deleteSchemaCachePrefix: vi.fn(async () => undefined),
  listInstalledAgents: vi.fn(async () => []),
  listPlugins: vi.fn(async () => []),
  listCompletionObjects: vi.fn(async () => []),
  cancelQuery: vi.fn(async () => true),
}));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));

let raw: ObjectSource;
const cleanups: (() => void)[] = [];

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === label);
}

function editor() {
  const root = document.querySelector<HTMLElement>("[data-object-source-editor] .cm-editor, [data-object-source-preview] .cm-editor");
  return root ? EditorView.findFromDOM(root) : null;
}

async function mount(initialEditing = true) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionStore();
  connections.connections = [{ id: "view-dialog", name: "Owner test", db_type: "oracle", database: "XE", username: "SCOTT" } as ConnectionConfig];
  connections.connectedIds.add("view-dialog");
  const state = reactive({ open: true, schema: requestedOwner, name: "MY_VIEW" });
  const saved = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(ObjectSourceDialog, {
        ...state,
        connectionId: "view-dialog",
        database: "XE",
        objectType: "VIEW",
        databaseType: "oracle",
        dialect: "mysql",
        initialEditing,
        onSaved: saved,
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(editor()).not.toBeNull(), { timeout: 30_000 });
  return { state, saved };
}

beforeEach(() => {
  vi.clearAllMocks();
  raw = { name: "MY_VIEW", schema: resolvedOwner, object_type: "VIEW", source: "SELECT 1 FROM DUAL", editable: true };
  backend.getObjectSource.mockImplementation(async () => JSON.parse(JSON.stringify(raw)));
  backend.buildEditableObjectSource.mockImplementation(async (input) => `CREATE OR REPLACE VIEW "${input.schema}"."${input.name}" AS\n${input.source}`);
  backend.executeQuery.mockImplementation(async () => ({ columns: [], rows: [], affected_rows: 0 }));
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

describe("object source dialog keeps the dictionary owner it read", () => {
  it("builds the editable view DDL from the resolved owner", async () => {
    await mount(true);

    expect(backend.getObjectSource.mock.calls[0]?.[2]).toBe(requestedOwner);
    expect(backend.buildEditableObjectSource).toHaveBeenCalledTimes(1);
    expect(backend.buildEditableObjectSource.mock.calls[0][0]).toMatchObject({ schema: resolvedOwner, name: "MY_VIEW" });
    expect(editor()!.state.doc.toString()).toContain(`"${resolvedOwner}"."MY_VIEW"`);
  });

  it("saves the view against the resolved owner instead of the requested spelling", async () => {
    const { saved } = await mount(true);
    await nextTick();

    button("objects.saveSource")!.click();
    await vi.waitFor(() => expect(backend.executeQuery).toHaveBeenCalledOnce());

    const [connectionId, database, sql, schema] = backend.executeQuery.mock.calls[0];
    expect(connectionId).toBe("view-dialog");
    expect(database).toBe("XE");
    expect(backend.buildExecutableObjectSourceStatements.mock.calls[0][0]).toMatchObject({ schema: resolvedOwner });
    expect(schema).toBe(resolvedOwner);
    expect(sql).toContain(`owner:${resolvedOwner}`);
    await vi.waitFor(() => expect(saved).toHaveBeenCalled());
  });
});
