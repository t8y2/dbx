import { expect, it, vi } from "vitest";
import * as tauri from "@/lib/backend/tauri";
import * as http from "@/lib/backend/http";

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<typeof import("@tauri-apps/api/core")>()), invoke }));
vi.mock("@tauri-apps/api/event", async (original) => ({ ...(await original<typeof import("@tauri-apps/api/event")>()), listen }));

it("rechecks the approved destination after installing a batch listener and removes the listener on rejection", async () => {
  let valid = true;
  const unlisten = vi.fn();
  listen.mockImplementationOnce(async () => {
    valid = false;
    return unlisten;
  });
  const assertDestination = () => {
    if (!valid) throw new Error("destination changed");
  };
  await expect(tauri.executeMultiWithProgress("c1", "db", "USE db; UPDATE t SET n=1;", vi.fn(), undefined, { assertDestination, executionId: "test" })).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  expect(unlisten).toHaveBeenCalledOnce();
});

it("keeps destination guards local for single statements and batches", async () => {
  const assertDestination = vi.fn();
  const options = { assertDestination, continueOnError: false };
  listen.mockResolvedValueOnce(vi.fn());
  invoke.mockResolvedValue([]);
  await tauri.executeMulti("c1", "db", "SELECT 1", undefined, "id", options);
  await tauri.executeMultiWithProgress("c1", "db", "SELECT 1; SELECT 2;", vi.fn(), undefined, { ...options, executionId: "id" });
  expect(invoke).toHaveBeenCalledTimes(2);
  for (const [command, args] of invoke.mock.calls) {
    expect(command).toEqual("execute_multi");
    expect(args).not.toHaveProperty("assertDestination");
    expect(args.continueOnError).toBe(false);
  }
  const fetch = vi.fn().mockResolvedValue(Response.json([]));
  vi.stubGlobal("fetch", fetch);
  try {
    await http.executeMultiWithProgress("c1", "db", "SELECT 1; SELECT 2;", vi.fn(), undefined, { ...options, executionId: "id" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(assertDestination).toHaveBeenCalledTimes(3);
  } finally {
    vi.unstubAllGlobals();
  }
});
