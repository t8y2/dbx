import { expect, test, vi } from "vitest";
import { updateSavedSqlTargets as updateViaHttp } from "@/lib/backend/http";
import { updateSavedSqlTargets as updateViaTauri } from "@/lib/backend/tauri";

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<typeof import("@tauri-apps/api/core")>()), invoke }));
vi.mock("@/lib/savedSql/savedSqlLibraryEvents", () => ({ notifySavedSqlLibraryChanged: notify }));

const updates = ["first", "second"].map((id) => ({ id, connectionId: "conn", database: "db", updatedAt: "now" }));

test("a single IPC call broadcasts once on partial success and never on total failure", async () => {
  const partial = [null, "missing"];
  invoke.mockResolvedValueOnce(partial).mockResolvedValueOnce(["missing", "missing"]);
  await expect(updateViaTauri(updates)).resolves.toEqual(partial);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("update_saved_sql_targets", { updates });
  expect(notify).toHaveBeenCalledTimes(1);
  await updateViaTauri(updates);
  expect(notify).toHaveBeenCalledTimes(1);
});

test("the web client posts all targets together and returns ordered results", async () => {
  const results = ["missing", null];
  const fetch = vi.fn().mockResolvedValue(Response.json(results));
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(updateViaHttp(updates)).resolves.toEqual(results);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/saved-sql\/files\/targets$/), expect.objectContaining({ method: "POST", body: JSON.stringify(updates) }));
  } finally {
    vi.unstubAllGlobals();
  }
});
