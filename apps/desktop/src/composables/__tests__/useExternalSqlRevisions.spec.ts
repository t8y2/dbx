import { computed, effectScope, reactive, nextTick } from "vue";
import { afterEach, it, expect, vi } from "vitest";
import { useExternalSqlRevisions } from "../useExternalSqlRevisions";
import { withExternalSqlFileAccess } from "@/lib/sql/externalSqlFileChanges";
import type { QueryTab } from "@/types/database";
import { useExternalSqlFileChanges } from "../useExternalSqlFileChanges";

const native = vi.hoisted(() => ({ inspectExternalSqlFile: vi.fn(), readExternalSqlFileSnapshot: vi.fn(), useQueryStore: vi.fn() }));
vi.mock("@/lib/backend/api", () => native);
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/stores/queryStore", () => native);
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useSqlFileWatch", () => ({ useSqlFileWatch: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onFocusChanged: () => vi.fn() }) }));

const version = { contentHash: "one", sizeBytes: 4, modifiedNs: "1" };
const setup = (path = "test.sql", enabled = true) => {
  vi.useFakeTimers();
  const tabs = reactive([{ id: "1", externalSqlPath: path, sql: "old", originalSql: "old", externalSqlFileVersion: { ...version }, externalSqlEncoding: "auto" as const }]);
  const write = vi.fn().mockResolvedValue({ kind: "written", version: { ...version, contentHash: "two" } });
  const pause = vi.fn();
  const scope = effectScope();
  const format = vi.fn(async (tab: (typeof tabs)[number]) => tab.sql);
  const saved = vi.fn((tab: (typeof tabs)[number], next: typeof version, sql: string) => {
    tab.originalSql = sql;
    tab.externalSqlFileVersion = next;
  });
  const update = vi.fn((id: string, sql: string) => {
    tabs.find((tab) => tab.id === id)!.sql = sql;
  });
  const history = scope.run(() => useExternalSqlRevisions(() => tabs, { write, format, saved, update }, pause))!;
  const tab = tabs[0]!;
  history.openHistory(tab.id);
  if (history.state.value) history.state.value.enabled = enabled;
  history.selected.value = "";
  return { tab, tabs, history, scope, write, pause, format, update, saved };
};
afterEach(() => vi.useRealTimers());
it("writes only the latest edit, keeps its encoding and preserves the previous version", async () => {
  const { tab, history, write, scope } = setup();
  tab.sql = "first";
  await nextTick();
  await vi.advanceTimersByTimeAsync(1000);
  tab.sql = "second";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledExactlyOnceWith("test.sql", "second", { encoding: "auto", expectedContentHash: "one" });
  expect(tab.originalSql).toBe("second");
  history.openHistory(tab.id);
  expect(history.state.value?.versions.map((v) => v.sql)).toEqual(["second", "old"]);
  scope.stop();
});
it.each(["conflict", "missing"])("pauses on %s without discarding edits", async (kind) => {
  const { tab, write, scope, pause } = setup();
  write.mockResolvedValueOnce({ kind });
  tab.sql = "x";
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(pause).toHaveBeenCalledOnce();
  expect(tab.originalSql).toBe("old");
  expect(tab.sql).toBe("x");
  scope.stop();
});
it("does not mark a newer edit as saved or write again after closing", async () => {
  const { tab, tabs, write, scope } = setup();
  write.mockImplementationOnce(async () => {
    tab.sql = "newer";
    return { kind: "written", version: { ...version, contentHash: "two" } };
  });
  tab.sql = "older";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(tab.originalSql).toBe("older");
  expect(tab.sql).toBe("newer");
  tabs.length = 0;
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(write).toHaveBeenCalledOnce();
  scope.stop();
});

it.each(["test.ddl", "test.PSQL", "test.plsql", "test.prc", "test.trg", "test.tsql", "test.js", "test.mjs"])("uses the shared format and saved callbacks for %s", async (path) => {
  const { tab, scope, format, write, saved, update } = setup(path);
  format.mockResolvedValueOnce("SELECT 1");
  tab.sql = "select 1";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledExactlyOnceWith(path, "SELECT 1", { encoding: "auto", expectedContentHash: "one" });
  expect(saved).toHaveBeenCalledExactlyOnceWith(tab, expect.objectContaining({ contentHash: "two" }), "SELECT 1");
  expect(update).toHaveBeenCalledExactlyOnceWith(tab.id, "SELECT 1");
  expect(tab.originalSql).toBe("SELECT 1");
  expect(tab.sql).toBe("SELECT 1");
  scope.stop();
});
it("restores a version only to the editor, preserving the current draft and disabling autosave", async () => {
  const { tab, history, scope, write, update } = setup();
  tab.sql = "unsaved draft";
  await nextTick();
  history.openHistory(tab.id);
  history.restore(0);
  expect(tab.sql).toBe("old");
  expect(update).toHaveBeenCalledExactlyOnceWith(tab.id, "old");
  expect(history.selected.value).toBe("");
  history.openHistory(tab.id);
  expect(history.state.value?.enabled).toBe(false);
  expect(history.state.value?.versions.map((v) => v.sql)).toContain("unsaved draft");
  history.selected.value = "";
  tab.sql = "further edit";
  await nextTick();
  await vi.advanceTimersByTimeAsync(4000);
  expect(write).not.toHaveBeenCalled();
  scope.stop();
});
it.each([
  ["test.sql", false],
  ["test.csv", true],
] as const)("never saves an ineligible or disabled tab %s", async (path, enabled) => {
  const { tab, scope, format, write } = setup(path, enabled);
  tab.sql = "manual edits";
  await nextTick();
  await vi.advanceTimersByTimeAsync(5000);
  expect(format).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  scope.stop();
});
it("abandons stale formatting if editing continues before the write", async () => {
  const { tab, scope, write, format } = setup();
  format.mockImplementationOnce(async () => {
    tab.sql = "newer";
    return "OLD";
  });
  tab.sql = "older";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledExactlyOnceWith("test.sql", "newer", { encoding: "auto", expectedContentHash: "one" });
  scope.stop();
});
it("does not apply formatting or advance the baseline on conflict", async () => {
  const { tab, scope, write, format, saved, update, pause } = setup();
  format.mockResolvedValueOnce("FORMATTED");
  write.mockResolvedValueOnce({ kind: "conflict" });
  tab.sql = "still typing";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(tab.sql).toBe("still typing");
  expect(saved).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(pause).toHaveBeenCalledOnce();
  scope.stop();
});

// Run both save paths and the file watcher against a shared versioned file.
// Hold the IPC response after the first write is visible to the watcher.
async function concurrentEditor() {
  const editor = setup();
  const { tab, scope, tabs, saved, write } = editor;
  const disk = { content: tab.originalSql, version: tab.externalSqlFileVersion };
  const ack = Promise.withResolvers<void>();
  const reportError = vi.fn();
  native.useQueryStore.mockReturnValue({
    tabs,
    isTabDirty: (current: QueryTab) => current.sql !== current.originalSql,
    updateExternalSqlFileVersion: (_id: string, next: typeof version) => {
      tab.externalSqlFileVersion = next;
    },
  });
  native.inspectExternalSqlFile.mockImplementation(async () => ({ kind: "present", ...disk.version }));
  native.readExternalSqlFileSnapshot.mockImplementation(async () => ({ ...disk }));
  const changes = scope.run(() =>
    useExternalSqlFileChanges({
      activeTab: computed(() => tabs[0] as QueryTab),
      recreateFile: vi.fn(),
      saveAsFile: vi.fn(),
      closeTab: vi.fn(),
      reportError,
    }),
  )!;
  await vi.advanceTimersByTimeAsync(0);
  write.mockImplementation(async (_path: string, sql: string, { expectedContentHash }) => {
    if (expectedContentHash !== disk.version.contentHash) return { kind: "conflict", currentVersion: disk.version };
    const next = { ...version, contentHash: sql, sizeBytes: sql.length };
    disk.content = sql;
    disk.version = next;
    await ack.promise;
    return { kind: "written", version: next };
  });
  const manual = () =>
    changes.saveWithChecks(tab as QueryTab, async (preparation) => {
      const sql = tab.sql;
      const result = await write(tab.externalSqlPath, sql, preparation);
      if (result.kind !== "written") return "retry";
      saved(tab, result.version, sql);
      return "saved";
    });
  return { ...editor, disk, ack, changes, manual, reportError };
}

it("queues a manual save and watcher behind autosave until the acknowledged baseline is current", async () => {
  const { tab, write, scope, disk, ack, changes, manual, pause, reportError } = await concurrentEditor();
  tab.sql = "autosave";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  expect(disk.content).toBe("autosave");
  expect(tab.originalSql).toBe("old");
  tab.sql = "manual";
  const notification = changes.checkActiveFile();
  const saving = manual();
  await vi.advanceTimersByTimeAsync(100);
  expect(changes.promptOpen.value).toBe(false);
  expect(write).toHaveBeenCalledOnce();
  ack.resolve();
  await Promise.all([notification, saving]);
  await vi.advanceTimersByTimeAsync(3000);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith("test.sql", "manual", expect.objectContaining({ expectedContentHash: "autosave" }));
  expect(disk.content).toBe("manual");
  expect(tab.originalSql).toBe("manual");
  expect(tab.externalSqlFileVersion).toEqual(disk.version);
  expect(changes.promptOpen.value).toBe(false);
  expect(pause).not.toHaveBeenCalled();
  expect(reportError).not.toHaveBeenCalled();
  scope.stop();
});

it.each([false, true])("drops the timer behind manual save and preserves further edits (%s)", async (editAgain) => {
  const { tab, write, scope, disk, ack, changes, manual, pause } = await concurrentEditor();
  tab.sql = "manual";
  const saving = manual();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledOnce();
  expect(disk.content).toBe("manual");
  if (editAgain) tab.sql = "new edit";
  ack.resolve();
  await saving;
  await vi.advanceTimersByTimeAsync(1999);
  expect(tab.originalSql).toBe("manual");
  expect(tab.externalSqlFileVersion).toEqual(disk.version);
  expect(tab.sql).toBe(editAgain ? "new edit" : "manual");
  expect(write).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(write).toHaveBeenCalledTimes(editAgain ? 2 : 1);
  expect(disk.content).toBe(tab.sql);
  expect(tab.originalSql).toBe(disk.content);
  expect(changes.promptOpen.value).toBe(false);
  expect(pause).not.toHaveBeenCalled();
  scope.stop();
});

it("prompts for a real external edit made between queued saves and respects cancellation", async () => {
  const { tab, write, scope, disk, ack, changes, manual, pause } = await concurrentEditor();
  tab.sql = "autosave";
  await nextTick();
  await vi.advanceTimersByTimeAsync(2000);
  tab.sql = "manual";
  const saving = manual();
  disk.content = "external";
  disk.version = { ...version, contentHash: "external" };
  ack.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.pendingPrompt.value).toMatchObject({ kind: "modified", context: "save", snapshot: { content: "external" } });
  changes.resolvePrompt("cancel");
  await saving;
  await vi.advanceTimersByTimeAsync(3000);
  expect(disk.content).toBe("external");
  expect(tab.sql).toBe("manual");
  expect(tab.originalSql).toBe("autosave");
  expect(tab.externalSqlFileVersion.contentHash).toBe("autosave");
  expect(pause).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledTimes(2);
  scope.stop();
});

it("checks the newly active tab after cancelling a save conflict on another file", async () => {
  const { tab, tabs, scope, disk, changes, manual, write } = await concurrentEditor();
  tab.sql = "manual";
  disk.content = "external";
  disk.version = { ...version, sizeBytes: 8, contentHash: disk.content };
  const saving = manual();
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.pendingPrompt.value).toMatchObject({ context: "save", path: "test.sql" });
  tabs.unshift({ ...tab, id: "2", externalSqlPath: "other.sql", sql: "other draft" });
  await nextTick();
  expect(changes.pendingPrompt.value?.path).toBe("test.sql");
  changes.resolvePrompt("cancel");
  await saving;
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.pendingPrompt.value).toMatchObject({ context: "reload", path: "other.sql", snapshot: { content: "external" } });
  expect(write).not.toHaveBeenCalled();
  changes.resolvePrompt("cancel");
  scope.stop();
});

it("orders path aliases even after a failure and leaves unrelated files free", async () => {
  const ack = Promise.withResolvers<void>();
  const blocked = withExternalSqlFileAccess("folder\\query.sql", () => ack.promise);
  const next = vi.fn(async () => "ready");
  const queued = withExternalSqlFileAccess("folder/query.sql", next);
  await withExternalSqlFileAccess("different.sql", async () => undefined);
  expect(next).not.toHaveBeenCalled();
  ack.reject(new Error("write failed"));
  await expect(blocked).rejects.toThrow("write failed");
  await expect(queued).resolves.toBe("ready");
});

it("requires a fresh confirmation when the disk changes again while save is queued", async () => {
  const { tab, disk, ack, write, changes, manual, scope, pause } = await concurrentEditor();
  tab.sql = "manual";
  disk.content = "outside";
  disk.version = { ...version, contentHash: disk.content };
  const saving = manual();
  await vi.advanceTimersByTimeAsync(2000);
  expect(changes.pendingPrompt.value).toMatchObject({ context: "save", snapshot: { content: "outside" } });
  expect(write).not.toHaveBeenCalled();
  disk.content = "outside again";
  disk.version = { ...version, contentHash: disk.content };
  changes.resolvePrompt("overwrite");
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.pendingPrompt.value).toMatchObject({ context: "save", snapshot: { content: "outside again" } });
  await changes.checkActiveFile();
  expect(disk.content).toBe("outside again");
  expect(tab.originalSql).toBe("old");
  changes.resolvePrompt("overwrite");
  ack.resolve();
  await saving;
  await vi.advanceTimersByTimeAsync(3000);
  expect(write.mock.calls.map((call) => call[2].expectedContentHash)).toEqual(["outside", "outside again"]);
  expect(tab.originalSql).toBe("manual");
  expect(tab.externalSqlFileVersion).toEqual(disk.version);
  expect(disk.content).toBe("manual");
  expect(changes.promptOpen.value).toBe(false);
  expect(pause).not.toHaveBeenCalled();
  scope.stop();
});
