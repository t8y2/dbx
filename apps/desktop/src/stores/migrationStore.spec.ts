import { describe, expect, it, vi } from "vitest";
import { useMigrationStore } from "./migrationStore";
import type { MigrationPreflight, MigrationReport } from "@/lib/backend/migration";

const pending = (): MigrationPreflight => ({
  migrationId: "secret-store-v1",
  state: "pending",
  needsMigration: true,
  keyRecoveryRequired: false,
  keyProviderAvailable: true,
  keyCreationAllowed: false,
  databasePlaintextCount: 2,
  connectionCount: 1,
  pluginSecretCount: 0,
  aiSecretCount: 0,
  tunnelSecretCount: 0,
  syncCredentialCount: 0,
  legacyJsonFiles: [],
  backupRequired: true,
});
const done = (): MigrationPreflight => ({ ...pending(), state: "succeeded", needsMigration: false, databasePlaintextCount: 0, backupPath: "/tmp/backup" });
const report: MigrationReport = { migrationId: "secret-store-v1", state: "succeeded", backupPath: "/tmp/backup", databasePlaintextCount: 2, legacyJsonFiles: [], verifiedSecretCount: 2 };

describe("migration store", () => {
  it("keeps the wizard blocked until explicit entry after a successful migration", async () => {
    const status = vi.fn().mockResolvedValueOnce(pending()).mockResolvedValue(done());
    const store = useMigrationStore({ migrationStatus: status, migrationStart: vi.fn().mockResolvedValue(report), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
    await store.initialize();
    expect(store.blocking.value).toBe(true);
    await store.start();
    expect(store.state.report).toEqual(report);
    expect(store.blocking.value).toBe(true);
    store.enter();
    expect(store.blocking.value).toBe(false);
  });

  it("preserves the report and status when cleanup fails", async () => {
    const cleanup = vi.fn().mockRejectedValue(new Error("failed"));
    const store = useMigrationStore({ migrationStatus: vi.fn().mockResolvedValue(done()), migrationStart: vi.fn(), migrationRetry: vi.fn(), migrationCleanupBackups: cleanup });
    await store.initialize();
    store.state.report = report;
    await store.cleanup();
    expect(store.state.error).toBe("cleanupFailed");
    expect(store.state.report).toEqual(report);
  });

  it("allows a completed migration with a retained backup to enter after restart", async () => {
    const store = useMigrationStore({ migrationStatus: vi.fn().mockResolvedValue(done()), migrationStart: vi.fn(), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
    await store.initialize();
    expect(store.completed.value).toBe(true);
    expect(store.blocking.value).toBe(false);
    expect(store.state.entered).toBe(false);
  });

  it("does not block a restart when migration is not required", async () => {
    const store = useMigrationStore({
      migrationStatus: vi.fn().mockResolvedValue({ ...done(), state: "not_required" }),
      migrationStart: vi.fn(),
      migrationRetry: vi.fn(),
      migrationCleanupBackups: vi.fn(),
    });
    await store.initialize();
    expect(store.completed.value).toBe(true);
    expect(store.blocking.value).toBe(false);
    expect(store.state.entered).toBe(false);
  });

  it.each(["succeeded", "not_required"] as const)("handles %s credential errors without starting migration or exposing paths", async (state) => {
    const locked = { ...done(), state, keyRecoveryRequired: true, keyProviderAvailable: false, keySource: "managed_data_dir", errorCode: "SECRET_RECORD_UNREADABLE", errorDetail: "/private/path" };
    const backend = { migrationStatus: vi.fn().mockResolvedValueOnce(locked).mockResolvedValue(done()), migrationStart: vi.fn(), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() };
    const store = useMigrationStore(backend);
    await store.initialize();
    expect(store.recovery.value).toBe(true);
    expect(store.blocking.value).toBe(true);
    await store.start();
    await store.retry();
    expect(backend.migrationStart).not.toHaveBeenCalled();
    expect(backend.migrationRetry).not.toHaveBeenCalled();
    expect(store.diagnostic()).toMatchObject({ keySource: "managed_data_dir", hasBackup: true });
    expect(JSON.stringify(store.diagnostic())).not.toMatch(/private|tmp/);
    await store.retryStatus();
    expect(store.recovery.value).toBe(false);
    expect(store.blocking.value).toBe(false);
  });

  it("keeps completed migration state on the status retry path when the device key needs recovery", async () => {
    const recovery = {
      ...done(),
      keyRecoveryRequired: true,
      keyProviderAvailable: false,
      keyStatus: "unavailable" as const,
      errorCode: "KEYRING_ACCESS_FAILED",
      errorMessage: "The platform credential store refused access",
    };
    const status = vi.fn().mockResolvedValueOnce(recovery).mockResolvedValue(done());
    const retry = vi.fn();
    const store = useMigrationStore({ migrationStatus: status, migrationStart: vi.fn(), migrationRetry: retry, migrationCleanupBackups: vi.fn() });

    await store.initialize();
    expect(store.state.status?.state).toBe("succeeded");
    expect(store.state.error).toBe("keyRecoveryRequired");
    expect(store.blocking.value).toBe(true);
    expect(store.diagnostic().keyRecoveryRequired).toBe(true);

    await store.retryStatus();
    expect(status).toHaveBeenNthCalledWith(2, true);
    expect(retry).not.toHaveBeenCalled();
    expect(store.completed.value).toBe(true);
    expect(store.blocking.value).toBe(false);
  });

  it("does not retry migration when key recovery becomes necessary after migration completes", async () => {
    const recovery = {
      ...done(),
      keyRecoveryRequired: true,
      keyProviderAvailable: false,
      keyStatus: "unavailable" as const,
      errorCode: "KEYRING_ACCESS_FAILED",
      errorMessage: "The platform credential store refused access",
    };
    const retry = vi.fn();
    const store = useMigrationStore({
      migrationStatus: vi.fn().mockResolvedValueOnce(pending()).mockResolvedValue(recovery),
      migrationStart: vi.fn().mockResolvedValue({ state: "succeeded" }),
      migrationRetry: retry,
      migrationCleanupBackups: vi.fn(),
    });

    await store.initialize();
    await store.start();

    expect(store.state.step).toBe(1);
    expect(store.state.error).toBe("keyRecoveryRequired");
    expect(store.state.status?.state).toBe("succeeded");
    expect(retry).not.toHaveBeenCalled();
  });

  it("keeps status failures on the status retry path", async () => {
    const status = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("unavailable"), { backendError: { code: "KEY_PROVIDER_UNAVAILABLE", detail: "safe detail" } }))
      .mockResolvedValue(done());
    const store = useMigrationStore({ migrationStatus: status, migrationStart: vi.fn(), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
    await store.initialize();
    expect(store.state.error).toBe("statusFailed");
    expect(store.state.errorCode).toBeNull();
    expect(store.state.errorMessage).toBeNull();
    await store.retryStatus();
    expect(store.state.error).toBeNull();
    expect(store.completed.value).toBe(true);
    expect(status).toHaveBeenNthCalledWith(1, false);
    expect(status).toHaveBeenNthCalledWith(2, true);
  });
  it("discards arbitrary transport exception values in state and diagnostics", async () => {
    const secret = "password=DO_NOT_EXPOSE";
    const failure = Object.assign(new Error(secret), { backendError: { code: secret, detail: secret } });
    const status = vi.fn().mockRejectedValue(failure);
    const store = useMigrationStore({ migrationStatus: status, migrationStart: vi.fn().mockRejectedValue(failure), migrationRetry: vi.fn().mockRejectedValue(failure), migrationCleanupBackups: vi.fn().mockRejectedValue(failure) });
    for (const action of [store.initialize, store.start, store.retry, store.cleanup]) {
      await action();
      expect(JSON.stringify(store.state)).not.toContain(secret);
      expect(JSON.stringify(store.diagnostic())).not.toContain(secret);
    }
  });

  it("shows safe preflight errors even when the migration is pending", async () => {
    const store = useMigrationStore({ migrationStatus: vi.fn().mockResolvedValue({ ...pending(), errorCode: "MISSING_PERSISTENT_KEY", errorMessage: "Configure a persistent key." }), migrationStart: vi.fn(), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
    await store.initialize();
    expect(store.state.error).toBe("migrationFailed");
    expect(store.state.errorCode).toBe("MISSING_PERSISTENT_KEY");
    expect(store.state.errorMessage).toBe("Configure a persistent key.");
  });

  it("does not show a failure for a managed key created by migration", async () => {
    const store = useMigrationStore({
      migrationStatus: vi.fn().mockResolvedValue({
        ...pending(),
        keyProviderAvailable: false,
        keyCreationAllowed: true,
        errorCode: "MISSING_MANAGED_KEY",
        errorMessage: "A managed data-directory secret key will be created when migration starts",
      }),
      migrationStart: vi.fn(),
      migrationRetry: vi.fn(),
      migrationCleanupBackups: vi.fn(),
    });

    await store.initialize();

    expect(store.state.error).toBeNull();
    expect(store.state.errorCode).toBe("MISSING_MANAGED_KEY");
  });

  it("treats an absent platform key as actionable setup before migration", async () => {
    const store = useMigrationStore({
      migrationStatus: vi.fn().mockResolvedValue({
        ...pending(),
        keyProviderAvailable: false,
        keyCreationAllowed: true,
        keyStatus: "will_create",
        errorCode: "KEY_PROVIDER_UNAVAILABLE",
        errorMessage: "The local secret provider is unavailable",
      }),
      migrationStart: vi.fn(),
      migrationRetry: vi.fn(),
      migrationCleanupBackups: vi.fn(),
    });

    await store.initialize();

    expect(store.state.error).toBeNull();
    expect(store.state.errorCode).toBe("KEY_PROVIDER_UNAVAILABLE");
    expect(store.diagnostic().keyStatus).toBe("will_create");
  });

  it("keeps completion through a failed cleanup and successful cleanup retry", async () => {
    let finishCleanup!: () => void;
    const cleanup = vi
      .fn()
      .mockRejectedValueOnce(new Error("password=secret"))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishCleanup = resolve;
          }),
      );
    const retry = vi.fn();
    const store = useMigrationStore({ migrationStatus: vi.fn().mockResolvedValue(done()), migrationStart: vi.fn(), migrationRetry: retry, migrationCleanupBackups: cleanup });
    await store.initialize();
    await store.cleanup();
    expect(store.state.error).toBe("cleanupFailed");
    expect(store.state.step).toBe(3);
    expect(store.completed.value).toBe(true);
    expect(store.state.status?.backupPath).toBe("/tmp/backup");
    const cleanupAttempt = store.cleanup();
    expect(store.state.busy).toBe(true);
    await store.cleanup();
    expect(cleanup).toHaveBeenCalledTimes(2);
    finishCleanup();
    await cleanupAttempt;
    store.enter();
    expect(store.state.entered).toBe(true);
    expect(store.state.busy).toBe(false);
    expect(store.state.step).toBe(3);
    expect(store.state.error).toBeNull();
    expect(store.completed.value).toBe(true);
    expect(store.state.status?.backupPath).toBeNull();
    expect(retry).not.toHaveBeenCalled();
  });

  it("recovers when a lost action response is followed by verified completion", async () => {
    const store = useMigrationStore({ migrationStatus: vi.fn().mockResolvedValueOnce(pending()).mockResolvedValue(done()), migrationStart: vi.fn().mockRejectedValue(new Error("response lost")), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
    await store.initialize();
    await store.start();
    expect(store.state.step).toBe(3);
    expect(store.state.error).toBeNull();
    expect(store.state.busy).toBe(false);
    expect(store.state.report).toBeNull();
    expect(store.blocking.value).toBe(true);
    store.enter();
    expect(store.blocking.value).toBe(false);
  });

  it("keeps the success page after retrying a failed status check in the same session", async () => {
    const status = vi.fn().mockResolvedValueOnce(pending()).mockRejectedValueOnce(new Error("status unavailable")).mockResolvedValueOnce(done());
    const store = useMigrationStore({ migrationStatus: status, migrationStart: vi.fn().mockRejectedValue(new Error("response lost")), migrationRetry: vi.fn(), migrationCleanupBackups: vi.fn() });
    await store.initialize();
    await store.start();
    expect(store.state.error).toBe("statusFailed");
    await store.retryStatus();
    expect(store.completed.value).toBe(true);
    expect(store.state.report).toBeNull();
    expect(store.blocking.value).toBe(true);
    store.enter();
    expect(store.blocking.value).toBe(false);
  });
  it("retries a failed migration and completes without losing the error report", async () => {
    const failed = { ...pending(), state: "failed" as const, errorCode: "BACKUP_FAILED", errorMessage: "Cannot create backup", failedStage: "backup" };
    const retry = vi.fn().mockResolvedValue(report);
    const store = useMigrationStore({ migrationStatus: vi.fn().mockResolvedValueOnce(failed).mockResolvedValue(done()), migrationStart: vi.fn().mockRejectedValue(new Error("failure")), migrationRetry: retry, migrationCleanupBackups: vi.fn() });
    await store.start();
    expect(store.state.errorCode).toBe("BACKUP_FAILED");
    expect(store.diagnostic().actionError).toBe("migrationFailed");
    expect(store.diagnostic().failedStage).toBe("backup");
    await store.retry();
    expect(retry).toHaveBeenCalledOnce();
    expect(store.state.step).toBe(3);
    expect(store.state.error).toBeNull();
  });
});

describe("credential recovery", () => {
  const recovery = () => ({ ...done(), keyRecoveryRequired: true, credentialResetAllowed: true, encryptedRecordCount: 19 });
  const setup = () => {
    const backend = {
      migrationStatus: vi.fn().mockResolvedValue(recovery()),
      migrationStart: vi.fn(),
      migrationRetry: vi.fn(),
      migrationCleanupBackups: vi.fn(),
      migrationPrepareCredentialReset: vi.fn().mockResolvedValue({ confirmationToken: "private-token", encryptedRecordCount: 19 }),
      migrationResetCredentials: vi.fn(),
    };
    return { backend, store: useMigrationStore(backend) };
  };
  it("requires preparation and explicit confirmation, and invalidates cancelled tokens", async () => {
    const { store, backend } = setup();
    await store.initialize();
    await store.resetCredentials(true);
    expect(backend.migrationResetCredentials).not.toHaveBeenCalled();
    await store.prepareCredentialReset();
    await store.resetCredentials(false);
    expect(backend.migrationResetCredentials).not.toHaveBeenCalled();
    expect(JSON.stringify(store.diagnostic())).not.toContain("private-token");
    store.cancelCredentialReset();
    await store.resetCredentials(true);
    expect(backend.migrationResetCredentials).not.toHaveBeenCalled();
  });
  it("retains reset success until explicit entry and prevents duplicate submissions", async () => {
    const { store, backend } = setup();
    await store.initialize();
    await store.prepareCredentialReset();
    backend.migrationStatus.mockResolvedValue(done());
    backend.migrationResetCredentials.mockResolvedValue({ backupPath: "/tmp/reset-backup", clearedRecordCount: 19, state: "succeeded" });
    await Promise.all([store.resetCredentials(true), store.resetCredentials(true)]);
    expect(backend.migrationResetCredentials).toHaveBeenCalledTimes(1);
    expect(backend.migrationResetCredentials).toHaveBeenCalledWith("private-token", true);
    expect(store.state.resetReport?.backupPath).toBe("/tmp/reset-backup");
    expect(store.blocking.value).toBe(true);
    expect(store.state.step).toBe(3);
    store.enter();
    expect(store.blocking.value).toBe(false);
  });
  it("preserves structured failure and backup information while refreshing status", async () => {
    const { store, backend } = setup();
    await store.initialize();
    await store.prepareCredentialReset();
    const failure = { code: "KEYRING_WRITE_FAILED", stage: "key_creation", backupPath: "/tmp/reset-backup" };
    backend.migrationResetCredentials.mockRejectedValue(failure);
    await store.resetCredentials(true);
    expect(store.state.resetFailure).toEqual(failure);
    expect(store.diagnostic().credentialResetFailure).toEqual({ code: failure.code, stage: failure.stage, hasBackup: true });
    expect(store.state.error).toBe("resetFailed");
    expect(store.state.resetPreparation).toBeNull();
    expect(backend.migrationStatus).toHaveBeenLastCalledWith(true);
    expect(store.blocking.value).toBe(true);
  });
  it("keeps a postcheck failure visible until entry when the fresh status is ready", async () => {
    const { store, backend } = setup();
    await store.initialize();
    await store.prepareCredentialReset();
    backend.migrationResetCredentials.mockRejectedValue({ code: "CREDENTIAL_RESET_POSTCHECK_FAILED", stage: "postcheck", backupPath: "/tmp/reset-backup" });
    backend.migrationStatus.mockResolvedValue(done());
    await store.resetCredentials(true);
    expect(store.state.step).toBe(3);
    expect(store.state.resetReport).toBeNull();
    expect(store.state.resetFailure?.backupPath).toBe("/tmp/reset-backup");
    expect(store.blocking.value).toBe(true);
    store.enter();
    expect(store.blocking.value).toBe(false);
  });
  it("does not offer reset when the backend disallows it and rechecks after preparation", async () => {
    const { store, backend } = setup();
    backend.migrationStatus.mockResolvedValue({ ...recovery(), credentialResetAllowed: false });
    await store.initialize();
    await store.prepareCredentialReset();
    expect(backend.migrationPrepareCredentialReset).not.toHaveBeenCalled();
    store.state.status = { ...recovery(), credentialResetAllowed: true };
    await store.prepareCredentialReset();
    expect(store.state.resetPreparation).toBeNull();
  });
});
