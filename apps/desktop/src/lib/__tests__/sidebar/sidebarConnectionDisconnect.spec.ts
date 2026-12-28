import { describe, expect, it, vi } from "vitest";
import { disconnectSidebarConnections, sidebarDisconnectToast } from "@/lib/sidebar/sidebarConnectionDisconnect";

describe("sidebar connection disconnect", () => {
  it("attempts every connection and reports success", async () => {
    const disconnect = vi.fn().mockResolvedValue(undefined);

    const result = await disconnectSidebarConnections(["conn-1", "conn-2"], disconnect);

    expect(disconnect.mock.calls).toEqual([["conn-1"], ["conn-2"]]);
    expect(result).toEqual({ succeeded: 2, failed: 0, firstError: undefined, failures: [] });
  });

  it("continues after a failure and retains the first error", async () => {
    const firstError = new Error("first failed");
    const disconnect = vi.fn().mockRejectedValueOnce(firstError).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("last failed"));

    const result = await disconnectSidebarConnections(["conn-1", "conn-2", "conn-3"], disconnect);

    expect(disconnect).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      succeeded: 1,
      failed: 2,
      firstError,
      failures: [
        { connectionId: "conn-1", error: firstError },
        { connectionId: "conn-3", error: expect.any(Error) },
      ],
    });
  });

  it("reports every failing connection, not only the first, and keeps the rest flowing", async () => {
    const errors = new Map([
      ["conn-1", new Error("pool busy")],
      ["conn-3", new Error("timeout")],
    ]);
    const calls: string[] = [];
    const disconnect = async (connectionId: string) => {
      calls.push(connectionId);
      const error = errors.get(connectionId);
      if (error) throw error;
    };

    const result = await disconnectSidebarConnections(["conn-1", "conn-2", "conn-3", "conn-4"], disconnect);

    expect(calls).toEqual(["conn-1", "conn-2", "conn-3", "conn-4"]);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(2);
    expect(result.failures.map((failure) => [failure.connectionId, (failure.error as Error).message])).toEqual([
      ["conn-1", "pool busy"],
      ["conn-3", "timeout"],
    ]);
  });

  it("does nothing for an empty target list", async () => {
    const disconnect = vi.fn();

    expect(await disconnectSidebarConnections([], disconnect)).toEqual({ succeeded: 0, failed: 0, firstError: undefined, failures: [] });
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("names every failing connection in the partial-failure toast", () => {
    const names: Record<string, string> = { "conn-1": "Alpha", "conn-2": "Beta", "conn-3": "Gamma" };
    const result = {
      succeeded: 1,
      failed: 2,
      firstError: new Error("pool busy"),
      failures: [
        { connectionId: "conn-1", error: new Error("pool busy") },
        { connectionId: "conn-3", error: new Error("timeout") },
      ],
    };

    expect(sidebarDisconnectToast(result, 3, (connectionId) => names[connectionId] ?? connectionId)).toEqual({
      key: "connection.disconnectSelectedPartialFailures",
      values: { succeeded: 1, failed: 2, failures: "Alpha: pool busy; Gamma: timeout" },
      timeout: 6000,
    });
  });

  it("keeps the short success message when nothing failed", () => {
    const success = { succeeded: 2, failed: 0, firstError: undefined, failures: [] };

    expect(sidebarDisconnectToast(success, 2, (connectionId) => connectionId)).toEqual({ key: "connection.disconnectedSelected", values: { count: 2 }, timeout: 2000 });
    expect(sidebarDisconnectToast(success, 1, (connectionId) => connectionId)).toEqual({ key: "connection.disconnected", values: {}, timeout: 2000 });
    expect(sidebarDisconnectToast({ succeeded: 0, failed: 1, firstError: new Error("down"), failures: [{ connectionId: "conn-9", error: new Error("down") }] }, 1, (id) => id)).toEqual({
      key: "connection.disconnectAllFailed",
      values: { failures: "conn-9: down" },
      timeout: 6000,
    });
  });
});
