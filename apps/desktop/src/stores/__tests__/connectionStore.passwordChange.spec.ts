import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, ConnectionSaveOptions } from "@/types/database";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";

const api = vi.hoisted(() => ({
  connectDb: vi.fn(),
  disconnectDb: vi.fn(),
  saveConnections: vi.fn(),
  sessionCredentialStatus: vi.fn(),
  forgetSessionCredential: vi.fn(),
  loadSchemaCache: vi.fn(),
  checkConnectionHealth: vi.fn(),
  connectionIdentifierQuote: vi.fn(),
}));
const requestPassword = vi.hoisted(() => vi.fn());
const retainedTabRefresh = vi.hoisted(() => vi.fn());

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/lib/backend/api", () => ({
  ...api,
  deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
  saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
  connectionDatabaseInfo: vi.fn().mockResolvedValue(undefined),
  listInstalledAgents: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/stores/connectionPasswordPromptStore", () => ({
  useConnectionPasswordPromptStore: () => ({ pending: null, requestPassword }),
}));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    rollbackConnectionTransactions: retainedTabRefresh,
    closeConnectionTabs: retainedTabRefresh,
    releaseConnectionTabs: retainedTabRefresh,
    invalidateConnectionMetadata: vi.fn(),
    tabs: [],
    flushPendingPersist: vi.fn().mockResolvedValue(undefined),
  }),
}));

const config: ConnectionConfig = {
  id: "vastbase-password-fixture",
  name: "Vastbase fixture",
  db_type: "vastbase",
  host: "localhost",
  port: 5432,
  username: "fixture_self",
  password: "fixture-old",
  save_password: true,
  edit_revision: "original",
  password_retirement_proof: "password-original",
};

const retirementProof = { credentialRevision: "password-original", runtimeReceipt: "runtime-fixture" };

function passwordRetirementReply(row: ConnectionConfig, options: ConnectionSaveOptions) {
  if (row.password_retirement_proof !== options.retirePassword?.proof.credentialRevision) throw new Error("CONNECTION_EDIT_CONFLICT");
  return {
    connection: { ...row, password: "", save_password: false, edit_revision: "retired", password_retirement_proof: "password-retired" },
    runtimeRetired: true,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("connectionStore password retirement", () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    });
    setActivePinia(createPinia());
    for (const mock of Object.values(api)) mock.mockReset().mockResolvedValue(undefined);
    api.connectDb.mockResolvedValue(config.id);
    api.sessionCredentialStatus.mockResolvedValue(true);
    api.loadSchemaCache.mockResolvedValue(null);
    retainedTabRefresh.mockReset();
    requestPassword.mockReset().mockResolvedValue({ password: "fixture-new", rememberPassword: false });
  });

  afterEach(() => vi.unstubAllGlobals());

  async function storeWithConnection() {
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().editorSettings.disconnectTabHandlingMode = "keep-tabs-keep-results";
    const store = useConnectionStore();
    store.connections = [{ ...config }, { ...config, id: "other-connection", password: "other-secret" }];
    store.connectedIds.add(config.id);
    api.saveConnections.mockImplementation(async (rows: ConnectionConfig[], _: string[], options: ConnectionSaveOptions) => {
      if (options.retirePassword) return passwordRetirementReply(store.getConfig(options.retirePassword.id)!, options);
      return { connections: rows };
    });
    return store;
  }

  it("blocks retained-tab reconnects before disconnect and clears only the changed connection", async () => {
    const store = await storeWithConnection();
    const releaseRetirement = deferred<void>();
    api.saveConnections.mockImplementationOnce(async (_: ConnectionConfig[], __: string[], options: ConnectionSaveOptions) => {
      await releaseRetirement.promise;
      return passwordRetirementReply(config, options);
    });
    let retainedTabError: unknown;
    retainedTabRefresh.mockImplementation(() => {
      void store.ensureConnected(config.id).catch((error) => {
        retainedTabError = error;
      });
    });
    const retirement = store.retirePasswordAfterChange(config.id, retirementProof);
    await expect(store.ensureConnected(config.id)).rejects.toThrow();
    await expect(store.connect(config)).rejects.toThrow();
    releaseRetirement.resolve();
    const outcome = await retirement;
    expect(outcome).toEqual({ status: "retired", fingerprint: connectionConfigFingerprint(store.getConfig(config.id)!) });
    expect(retainedTabError).toBeInstanceOf(Error);
    expect(api.connectDb).not.toHaveBeenCalled();
    expect(api.checkConnectionHealth).not.toHaveBeenCalled();
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
    expect(api.disconnectDb).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)).toMatchObject({ password: "", save_password: false });
    expect(store.getConfig("other-connection")?.password).toBe("other-secret");
    expect(api.saveConnections).toHaveBeenCalledWith(
      [],
      [],
      { retirePassword: { id: config.id, proof: retirementProof } },
    );
    await expect(store.ensureConnected(config.id, { forceReconnect: true })).rejects.toThrow();
  });

  it("requires fresh input for explicit reconnect even if a caller retains the old config", async () => {
    const store = await storeWithConnection();
    await store.retirePasswordAfterChange(config.id, retirementProof);
    await store.connect(config);
    expect(requestPassword).toHaveBeenCalledTimes(1);
    expect(api.connectDb).toHaveBeenCalledWith(expect.objectContaining({ password: "fixture-new", save_password: false }), expect.any(Number));
    expect(store.getConfig(config.id)?.password).toBe("");
    await expect(store.ensureConnected(config.id, { verifyHealth: false })).resolves.toBeUndefined();
  });

  it("retires a remembered password that committed before its acknowledgement reached this window", async () => {
    const store = await storeWithConnection();
    const original = { ...config, password: "", save_password: false };
    store.connections[0] = original;
    store.connectedIds.delete(config.id);
    let persisted = original;
    const committed = deferred<void>();
    const acknowledge = deferred<void>();
    api.sessionCredentialStatus.mockResolvedValue(false);
    requestPassword.mockResolvedValueOnce({ password: config.password, rememberPassword: true });
    api.saveConnections.mockImplementation(async ([row]: ConnectionConfig[], _: string[], options: ConnectionSaveOptions) => {
      if (options.retirePassword) {
        const result = passwordRetirementReply(persisted, options);
        persisted = result.connection;
        return result;
      }
      if (options.conditions?.updates[config.id] !== persisted.edit_revision) throw new Error("CONNECTION_EDIT_CONFLICT");
      const result = { ...row, edit_revision: "remembered", password_retirement_proof: "password-remembered" };
      persisted = result;
      if (row.save_password) {
        committed.resolve();
        await acknowledge.promise;
      }
      return { connections: [result] };
    });
    const connecting = store.connect(original).catch((error: unknown) => error);
    await committed.promise;
    const retiring = store.retirePasswordAfterChange(config.id, retirementProof);
    await vi.waitFor(() => expect(api.saveConnections).toHaveBeenCalledTimes(2));
    expect(api.disconnectDb).not.toHaveBeenCalled();
    acknowledge.resolve();

    await expect(retiring).resolves.toMatchObject({ status: "retired" });
    expect(await connecting).toBeInstanceOf(Error);
    expect(persisted).toMatchObject({ password: "", save_password: false, edit_revision: "retired" });
    expect(store.getConfig(config.id)).toMatchObject(persisted);
    expect(api.saveConnections.mock.calls.map(([, , options]) => options.retirePassword?.proof.credentialRevision ?? options.conditions.updates[config.id])).toEqual(["original", "password-original", "password-remembered"]);
  });

  describe.each(["connect", "ensureConnected"] as const)("%s credential persistence", (method) => {
    it.each(["none", "transient", "remembered"] as const)("does not restore a retired password after a delayed save with %s fresh reconnect", async (reconnect) => {
      const store = await storeWithConnection();
      const unsaved = { ...config, password: "", save_password: false };
      store.connections[0] = unsaved;
      store.connectedIds.delete(config.id);
      store.connectedIds.add("other-connection");
      const other = { ...store.getConfig("other-connection")! };
      const oldSave = deferred<void>();
      const oldSaveEntered = deferred<void>();
      let persisted = store.connections.map((connection) => ({ ...connection }));
      let nextRevision = 0;
      api.saveConnections.mockImplementation(async (snapshot: ConnectionConfig[], _: string[], options: ConnectionSaveOptions) => {
        if (options.retirePassword) {
          const result = passwordRetirementReply(persisted.find((connection) => connection.id === config.id)!, options);
          persisted = persisted.map((connection) => connection.id === config.id ? result.connection : connection);
          return result;
        }
        const saved = snapshot.map((connection) => ({ ...connection }));
        if (saved.find((connection) => connection.id === config.id)?.password === config.password) {
          oldSaveEntered.resolve();
          await oldSave.promise;
        }
        const byId = new Map(persisted.map((connection) => [connection.id, connection]));
        for (const connection of saved) {
          if (byId.get(connection.id)?.edit_revision !== options.conditions?.updates[connection.id]) {
            throw new Error("CONNECTION_EDIT_CONFLICT");
          }
          byId.set(connection.id, { ...connection, edit_revision: `saved-${++nextRevision}`, password_retirement_proof: `password-${nextRevision}` });
        }
        persisted = [...byId.values()];
        return { connections: saved.map((connection) => byId.get(connection.id)) };
      });
      api.sessionCredentialStatus.mockResolvedValue(false);
      requestPassword.mockResolvedValueOnce({ password: config.password, rememberPassword: true });

      const connecting = (method === "connect" ? store.connect(unsaved) : store.ensureConnected(config.id)).catch((error: unknown) => error);
      await oldSaveEntered.promise;
      const waiting = method === "ensureConnected" ? store.ensureConnected(config.id, { forceReconnect: true }).catch((error: unknown) => error) : undefined;
      expect(store.connectedIds.has(config.id)).toBe(true);
      await store.retirePasswordAfterChange(config.id, retirementProof);
      expect(store.getConfig(config.id)).toMatchObject({ password: "", save_password: false });
      expect(persisted.find((connection) => connection.id === config.id)).toMatchObject({ password: "", save_password: false });

      if (reconnect !== "none") {
        requestPassword.mockResolvedValueOnce({ password: "fixture-new", rememberPassword: reconnect === "remembered" });
        await store.connect(unsaved);
        expect(api.connectDb).toHaveBeenLastCalledWith(expect.objectContaining({ password: "fixture-new" }), expect.any(Number));
      }
      const current = store.connections.map((connection) => ({ ...connection }));
      const active = store.activeConnectionId;
      const currentError = store.connectionErrors[config.id];
      const disconnectCount = api.disconnectDb.mock.calls.length;
      oldSave.resolve();
      const result = await connecting;
      const waitingResult = await waiting;

      expect.soft(store.connections).toEqual(current);
      expect.soft(store.getConfig(config.id)).toMatchObject(persisted.find((connection) => connection.id === config.id)!);
      expect(api.saveConnections).toHaveBeenCalledTimes(reconnect === "remembered" ? 3 : 2);
      expect(store.connectedIds.has(config.id)).toBe(reconnect !== "none");
      expect(store.activeConnectionId).toBe(active);
      expect(store.connectionErrors[config.id]).toBe(currentError);
      expect(api.disconnectDb).toHaveBeenCalledTimes(disconnectCount);
      expect(store.getConfig("other-connection")).toEqual(other);
      expect(store.connectedIds.has("other-connection")).toBe(true);
      expect(persisted.find((connection) => connection.id === "other-connection")).toEqual(other);
      expect(result).toBeInstanceOf(Error);
      if (waiting) expect(waitingResult).toBeInstanceOf(Error);
      if (reconnect === "none") await expect(store.ensureConnected(config.id)).rejects.toThrow();
      else await expect(store.ensureConnected(config.id, { verifyHealth: false })).resolves.toBeUndefined();
    });

    it.each([false, true])("does not save a retired password after metadata resumes (fresh reconnect: %s)", async (reconnect) => {
      const store = await storeWithConnection();
      const unsaved = { ...config, db_type: "gaussdb" as const, password: "", save_password: false };
      store.connections[0] = unsaved;
      store.connectedIds.delete(config.id);
      const metadata = deferred<string>();
      const metadataEntered = deferred<void>();
      api.connectionIdentifierQuote.mockImplementationOnce(() => {
        metadataEntered.resolve();
        return metadata.promise;
      });
      api.sessionCredentialStatus.mockResolvedValue(false);
      requestPassword.mockResolvedValueOnce({ password: config.password, rememberPassword: true });

      const connecting = (method === "connect" ? store.connect(unsaved) : store.ensureConnected(config.id)).catch((error: unknown) => error);
      await metadataEntered.promise;
      expect(store.connectedIds.has(config.id)).toBe(true);
      expect(api.saveConnections).not.toHaveBeenCalled();
      await store.retirePasswordAfterChange(config.id, retirementProof);
      if (reconnect) await store.connect(unsaved);
      const current = store.connections.map((connection) => ({ ...connection }));
      const active = store.activeConnectionId;
      const currentError = store.connectionErrors[config.id];
      metadata.resolve('"');
      const result = await connecting;

      expect(store.connections).toEqual(current);
      expect(api.saveConnections).toHaveBeenCalledTimes(1);
      expect(api.saveConnections).toHaveBeenLastCalledWith(
        [],
        [],
        { retirePassword: { id: config.id, proof: retirementProof } },
      );
      expect(store.connectedIds.has(config.id)).toBe(reconnect);
      expect(store.activeConnectionId).toBe(active);
      expect(store.connectionErrors[config.id]).toBe(currentError);
      expect(api.disconnectDb).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(Error);
    });
  });

  it.each(["connect", "ensureConnected"] as const)("cancels %s already waiting on a previous disconnect", async (method) => {
    const store = await storeWithConnection();
    let finishDisconnect!: () => void;
    api.disconnectDb.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDisconnect = resolve;
        }),
    );
    const disconnect = store.disconnect(config.id);
    const pendingConnect = (method === "connect" ? store.connect(config) : store.ensureConnected(config.id)).catch((error: unknown) => error);
    const retirement = store.retirePasswordAfterChange(config.id, retirementProof);
    finishDisconnect();
    await Promise.all([disconnect, retirement]);
    expect(await pendingConnect).toBeInstanceOf(Error);
    expect(api.connectDb).not.toHaveBeenCalled();
  });

  it("keeps automatic reconnect blocked when fresh input is cancelled or rejected", async () => {
    const store = await storeWithConnection();
    await store.retirePasswordAfterChange(config.id, retirementProof);
    requestPassword.mockResolvedValueOnce(null);
    await expect(store.connect(config)).rejects.toThrow();
    expect(api.connectDb).not.toHaveBeenCalled();
    api.connectDb.mockRejectedValueOnce(new Error("server rejected new password"));
    await expect(store.connect(config)).rejects.toThrow("server rejected new password");
    await expect(store.ensureConnected(config.id)).rejects.toThrow();
    expect(store.getConfig(config.id)?.password).toBe("");
  });

  it("stays blocked if password retirement fails after the server changed the password", async () => {
    const store = await storeWithConnection();
    api.saveConnections.mockRejectedValueOnce(new Error("fixture cleanup failure"));
    await expect(store.retirePasswordAfterChange(config.id, retirementProof)).rejects.toThrow();
    await expect(store.ensureConnected(config.id)).rejects.toThrow();
    await expect(store.connect(config)).rejects.toThrow();
    expect(api.connectDb).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)?.password).toBe("");
  });

  it("leaves runtime credential retirement to the exact backend snapshot", async () => {
    const store = await storeWithConnection();
    api.sessionCredentialStatus.mockResolvedValue(false);
    await store.retirePasswordAfterChange(config.id, retirementProof);
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
    expect(store.connectedIds.has(config.id)).toBe(false);
  });

  it("skips retirement when the acknowledgement belongs to an edited same-id connection", async () => {
    const store = await storeWithConnection();
    store.connections[0] = { ...config, host: "edited-host", password_retirement_proof: "password-edited" };

    await expect(store.retirePasswordAfterChange(config.id, retirementProof)).resolves.toEqual({ status: "skipped" });

    expect(store.getConfig(config.id)).toMatchObject({ host: "edited-host", password: config.password, save_password: true });
    expect(api.disconnectDb).not.toHaveBeenCalled();
    expect(api.saveConnections).toHaveBeenCalledWith([], [], { retirePassword: { id: config.id, proof: retirementProof } });
    expect(api.sessionCredentialStatus).not.toHaveBeenCalled();
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
  });

  it("does not publish a delayed retirement after a different login has been loaded", async () => {
    const store = await storeWithConnection();
    const completion = deferred<void>();
    const entered = deferred<void>();
    api.saveConnections.mockImplementationOnce(async (_: ConnectionConfig[], __: string[], options: ConnectionSaveOptions) => {
      entered.resolve();
      await completion.promise;
      return passwordRetirementReply(config, options);
    });

    const retirement = store.retirePasswordAfterChange(config.id, retirementProof);
    await entered.promise;
    store.connections[0] = { ...config, host: "edited-host", password_retirement_proof: "password-edited" };
    completion.resolve();

    await expect(retirement).resolves.toEqual({ status: "skipped" });
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)).toMatchObject({ host: "edited-host", password: config.password, save_password: true });
    expect(store.connectionErrors[config.id]).toBeUndefined();
  });

  it("does not apply old disconnect tab handling after config changes during metadata cleanup", async () => {
    const store = await storeWithConnection();
    const metadataRead = deferred<null>();
    const metadataEntered = deferred<void>();
    api.loadSchemaCache.mockImplementationOnce(() => {
      metadataEntered.resolve();
      return metadataRead.promise;
    });

    const retirement = store.retirePasswordAfterChange(config.id, retirementProof);
    await metadataEntered.promise;
    store.connections[0] = { ...store.getConfig(config.id)!, host: "edited-host" };
    metadataRead.resolve(null);

    await expect(retirement).resolves.toEqual({ status: "skipped" });
    expect(retainedTabRefresh).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)).toMatchObject({ host: "edited-host", password: "", save_password: false });
  });
});
