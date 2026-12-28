import { afterEach, expect, it, vi } from "vitest";
import { completeAppClose } from "@/lib/backend/tauri";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

afterEach(() => {
  invoke.mockReset();
});

it("keeps shared connections alive while another window can still cancel", async () => {
  const disconnect = vi.fn();
  invoke.mockResolvedValueOnce(null);
  await completeAppClose("quit", "pending", { enabled: true, connectionIds: new Set(["shared"]), disconnect });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("complete_app_close", { action: "quit", quitRequestId: "pending", disconnectConnectionIds: ["shared"] });
  expect(disconnect).not.toHaveBeenCalled();
});

it("disconnects the combined list once and acknowledges the approved quit even after a disconnect failure", async () => {
  const disconnect = vi.fn().mockRejectedValueOnce(new Error("already closed")).mockResolvedValueOnce(undefined);
  invoke.mockResolvedValueOnce({ requestId: "approved", connectionIds: ["shared", "other", "shared"] }).mockResolvedValueOnce(null);
  await completeAppClose("quit", undefined, { enabled: true, connectionIds: ["shared"], disconnect });
  expect(disconnect.mock.calls).toEqual([["shared"], ["other"]]);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith("complete_app_close", { action: "quit", quitRequestId: "approved" });
  expect(invoke.mock.invocationCallOrder[1]).toBeGreaterThan(disconnect.mock.invocationCallOrder[1]);
});

it.each(["hide", "quit"] as const)("does not queue a disconnect when hiding or when cleanup is disabled (%s)", async (action) => {
  const disconnect = vi.fn();
  invoke.mockResolvedValueOnce(null);
  await completeAppClose(action, undefined, { enabled: action === "hide", connectionIds: ["shared"], disconnect });
  expect(invoke.mock.calls[0][1].disconnectConnectionIds).toBeUndefined();
  expect(disconnect).not.toHaveBeenCalled();
});
