import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentUpdateBlocker } from "@/lib/backend/tauri";

const api = vi.hoisted(() => ({ checkAgentUpdateBlockers: vi.fn() }));
const toast = vi.hoisted(() => vi.fn());
const connectionStore = vi.hoisted(() => ({
  connections: [
    { id: "conn-prod", name: "生产库", db_type: "oracle" },
    { id: "conn-report", name: "报表库", db_type: "oracle" },
  ],
  disconnect: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => api);
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => connectionStore }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { useDriverUpdateBlockerRecovery } from "@/composables/useDriverUpdateBlockerRecovery";

function blocker(overrides: Partial<AgentUpdateBlocker> = {}): AgentUpdateBlocker {
  return { db_type: "oracle", label: "Oracle", connections: ["生产库"], connection_ids: ["conn-prod"], ...overrides };
}

describe("useDriverUpdateBlockerRecovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    connectionStore.disconnect.mockResolvedValue(undefined);
  });

  it("disconnects only the blocking connections and retries once cleared", async () => {
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    const retry = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker()], retry);
    expect(recovery.open.value).toBe(true);
    expect(recovery.blockers.value).toHaveLength(1);

    await recovery.confirm();

    expect(connectionStore.disconnect).toHaveBeenCalledTimes(1);
    expect(connectionStore.disconnect).toHaveBeenCalledWith("conn-prod");
    expect(api.checkAgentUpdateBlockers).toHaveBeenCalledWith(["oracle"]);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(recovery.open.value).toBe(false);
    expect(recovery.blockers.value).toEqual([]);
  });

  it("keeps the dialog open and skips the retry when a connection stays busy", async () => {
    const remaining = blocker({ connections: ["生产库"], connection_ids: ["conn-prod"] });
    api.checkAgentUpdateBlockers.mockResolvedValue([remaining]);
    const retry = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker()], retry);
    await recovery.confirm();

    expect(retry).not.toHaveBeenCalled();
    expect(recovery.open.value).toBe(true);
    expect(recovery.blockers.value).toEqual([remaining]);
    expect(toast).toHaveBeenCalledWith("driverStore.driverUpdateBlocked", 8000);
  });

  it("falls back to matching connection names when ids are missing", async () => {
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    const retry = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker({ connections: ["报表库"], connection_ids: undefined })], retry);
    await recovery.confirm();

    expect(connectionStore.disconnect).toHaveBeenCalledWith("conn-report");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("warns without disconnecting when no blocking connection can be resolved", async () => {
    const retry = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker({ connections: ["未知库"], connection_ids: [] })], retry);
    await recovery.confirm();

    expect(connectionStore.disconnect).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(recovery.open.value).toBe(true);
    expect(toast).toHaveBeenCalledWith("driverStore.driverUpdateBlockedDisconnectFailed", 8000);
  });

  it("clears pending state on cancel without touching connections", () => {
    const retry = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker()], retry);
    recovery.cancel();

    expect(recovery.open.value).toBe(false);
    expect(recovery.blockers.value).toEqual([]);
    expect(connectionStore.disconnect).not.toHaveBeenCalled();
  });

  it("queues a second blocked update instead of overwriting the pending retry", async () => {
    let finishDisconnect!: () => void;
    connectionStore.disconnect.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDisconnect = resolve;
        }),
    );
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    const retryOracle = vi.fn(async () => undefined);
    const retryDameng = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker()], retryOracle);
    const confirming = recovery.confirm();
    await Promise.resolve();
    // A queued install reports a second blocked driver while Oracle is still disconnecting.
    recovery.prompt([blocker({ db_type: "dameng", label: "Dameng", connections: ["报表库"], connection_ids: ["conn-report"] })], retryDameng);
    expect(recovery.blockers.value[0].db_type).toBe("oracle");

    finishDisconnect();
    await confirming;
    expect(retryOracle).toHaveBeenCalledTimes(1);
    expect(retryDameng).not.toHaveBeenCalled();
    expect(recovery.open.value).toBe(true);
    expect(recovery.blockers.value[0].db_type).toBe("dameng");

    await recovery.confirm();
    expect(retryDameng).toHaveBeenCalledTimes(1);
    expect(recovery.open.value).toBe(false);
  });

  it("keeps FIFO order for requests queued during a retry and lets cancel advance to the next prompt", async () => {
    let finishFirstDisconnect!: () => void;
    connectionStore.disconnect
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirstDisconnect = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    const retryA2 = vi.fn(async () => undefined);
    const retryB = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();
    const retryA = vi.fn(async () => {
      // The retry itself is blocked again (e.g. another connection took the driver) while suspended.
      recovery.prompt([blocker()], retryA2);
      expect(recovery.open.value).toBe(false);
    });

    recovery.prompt([blocker()], retryA);
    const confirming = recovery.confirm();
    await Promise.resolve();
    recovery.prompt([blocker({ db_type: "dameng", label: "Dameng", connections: ["报表库"], connection_ids: ["conn-report"] })], retryB);
    finishFirstDisconnect();
    await confirming;

    expect(retryA).toHaveBeenCalledTimes(1);
    expect(retryA2).not.toHaveBeenCalled();
    expect(recovery.open.value).toBe(true);
    expect(recovery.blockers.value[0].db_type).toBe("dameng");

    recovery.cancel();
    expect(recovery.open.value).toBe(true);
    expect(recovery.blockers.value[0].db_type).toBe("oracle");

    await recovery.confirm();
    expect(retryA2).toHaveBeenCalledTimes(1);
    expect(retryB).not.toHaveBeenCalled();
    expect(recovery.open.value).toBe(false);
  });

  it("reports a retry failure separately from a disconnect failure", async () => {
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    const retry = vi.fn(async () => {
      throw new Error("registry offline");
    });
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker()], retry);
    await recovery.confirm();

    expect(connectionStore.disconnect).toHaveBeenCalledWith("conn-prod");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith("driverStore.driverUpdateBlockedRetryFailed", 8000);
    expect(recovery.open.value).toBe(false);
  });

  it("keeps the dialog open and reports a disconnect failure when disconnecting rejects", async () => {
    connectionStore.disconnect.mockRejectedValueOnce(new Error("pool busy"));
    api.checkAgentUpdateBlockers.mockResolvedValue([blocker()]);
    const retry = vi.fn(async () => undefined);
    const recovery = useDriverUpdateBlockerRecovery();

    recovery.prompt([blocker()], retry);
    await recovery.confirm();

    expect(retry).not.toHaveBeenCalled();
    expect(recovery.open.value).toBe(true);
    expect(toast).toHaveBeenCalledWith("driverStore.driverUpdateBlockedDisconnectFailed", 8000);
  });
});
