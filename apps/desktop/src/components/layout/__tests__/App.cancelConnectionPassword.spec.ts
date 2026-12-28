// @vitest-environment happy-dom
import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type App } from "vue";
import DbxApp from "@/App.vue";
import { useSchemaOptions } from "@/composables/useSchemaOptions";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import { completionTablesCacheKey, encodeCompletionTablesCache } from "@/lib/metadata/completionCachePersistence";
import { quickOpenMetadataConnectionFingerprint } from "@/lib/quickOpen/quickOpenMetadataCache";
import { useConnectionStore } from "@/stores/connectionStore";
import { useConnectionPasswordPromptStore } from "@/stores/connectionPasswordPromptStore";
import { useQueryStore } from "@/stores/queryStore";

let app: App | undefined;
let container: HTMLElement;

afterEach(async () => {
  app?.unmount();
  await vi.dynamicImportSettled();
  container?.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("cancels a HighGo quick connection without starting a login or a metadata session (#17034)", async () => {
  const connection = { id: "highgo-1", name: "HighGo test", db_type: "highgo", driver_profile: "highgo", database: "app", username: "test", password: "", save_password: false, host: "127.0.0.1", port: 5866, transport_layers: [] };
  const databaseRequests: string[] = [];
  const cacheReads: string[] = [];
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      close = vi.fn();
    },
  );
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(input, window.location.href);
    // Only GET reads the local snapshot. Writes, deletes and all database
    // metadata endpoints below must stay silent until the user logs in.
    if (pathname === "/api/schema/cache" && (init?.method ?? "GET") === "GET") {
      const key = searchParams.get("cache_key") ?? "";
      cacheReads.push(key);
      if (key === completionTablesCacheKey(connection.id, connection.database)) {
        const fingerprint = quickOpenMetadataConnectionFingerprint(store.getConfig(connection.id)!);
        return Response.json(encodeCompletionTablesCache(fingerprint, [{ name: "users" }], false));
      }
      return Response.json(null);
    }
    if (pathname === "/api/connection/list") return Response.json([connection]);
    if (pathname === "/api/connection/is-open" || pathname === "/api/connection/session-credential-status") return Response.json(false);
    if (pathname === "/api/layout/sidebar") return Response.json(null);
    if (pathname === "/api/saved-sql") return Response.json({ files: [], folders: [] });
    if (pathname === "/api/version") return Response.json({ version: "0.0.0-test" });
    if (pathname.startsWith("/api/schema/") || /^\/api\/connection\/(connect|test|check-health|prewarm)/.test(pathname)) databaseRequests.push(pathname);
    if (pathname === "/api/connection/connect") return Response.json(connection.id);
    if (pathname === "/api/schema/schemas") return Response.json(["public"]);
    return Response.json([]);
  });

  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  const prompt = useConnectionPasswordPromptStore();
  const query = useQueryStore();
  const { getSchemaOptionsError, getSchemaOptionsForDb } = useSchemaOptions();
  const { visible } = useToast();
  container = document.createElement("div");
  document.body.append(container);
  app = createApp(DbxApp, { startupAuthentication: { required: false, authenticated: true, setup_required: false } })
    .use(pinia)
    .use(i18n);
  app.mount(container);
  const quickConnect = () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(connection.name));
  const cancelButton = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === i18n.global.t("connection.promptPasswordCancel"));

  // Cancel immediately on the first mount and after editor setup on subsequent
  // attempts. A late prefetch must not reopen the dismissed password prompt.
  for (let attempt = 0; attempt < 3; attempt++) {
    await vi.waitFor(() => expect(quickConnect()).toBeDefined(), { timeout: 5000 });
    quickConnect()!.click();
    await vi.waitFor(
      () => {
        expect(prompt.pending?.connectionId).toBe(connection.id);
        expect(cancelButton()).toBeDefined();
        if (attempt > 0) expect(container.querySelector(".cm-editor")).not.toBeNull();
      },
      { timeout: 5000 },
    );
    cancelButton()!.click();
    await vi.waitFor(() => expect(store.connectingIds.size).toBe(0));
    await vi.dynamicImportSettled();
    expect(databaseRequests).toEqual([]);
    expect(prompt.pending).toBeUndefined();
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toBeUndefined();
    expect(getSchemaOptionsError(connection.id, connection.database)).toBeUndefined();
    expect(visible.value).toBe(false);
    if (attempt < 2) query.closeTab(query.tabs[0]!.id, { force: true });
  }

  expect(cacheReads).toContain(completionTablesCacheKey(connection.id, connection.database));
  expect(store.lookupLocalCompletionTables(connection.id, connection.database, "us")).toMatchObject([{ name: "users" }]);

  // Typing in the tab left behind by cancellation requests table completion.
  // Wait for the real lookup so this cannot pass by beating the typing delay.
  const lookup = vi.spyOn(store, "listCompletionTables");
  const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!;
  editor.focus();
  const sql = "SELECT * FROM us";
  editor.dispatch({ changes: { from: 0, insert: sql }, selection: { anchor: sql.length }, annotations: Transaction.userEvent.of("input.type") });
  await vi.waitFor(() => expect(lookup).toHaveBeenCalled(), { timeout: 3000 });
  expect(prompt.pending).toBeUndefined();
  expect(databaseRequests).toEqual([]);

  // The same editor should warm its completion data once a later login succeeds.
  const retry = store.ensureConnected(connection.id);
  await vi.waitFor(() => expect(prompt.pending?.connectionId).toBe(connection.id));
  prompt.submit("one-time-input", false);
  await retry;
  await vi.waitFor(() => expect(store.lookupLocalCompletionSchemas(connection.id, connection.database)).toContain("public"));
  await vi.waitFor(() => expect(getSchemaOptionsForDb(connection.id, connection.database)).toContain("public"));
  expect(databaseRequests[0]).toBe("/api/connection/connect");
}, 20000);
