import { afterEach, describe, expect, it, vi } from "vitest";
import { useFileSnapshotAutoUpload, type FileSnapshotAutoUploadAdapter } from "../useFileSnapshotAutoUpload";

vi.mock("vue", () => ({
  onMounted: () => {},
  onUnmounted: () => {},
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings: {} }),
}));

vi.mock("@/lib/backend/debugLog", () => ({
  appendDebugLog: vi.fn(),
}));

interface TestConfig {
  endpoint: string;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useFileSnapshotAutoUpload", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("skips upload when configuration is cleared while awaiting secretsStatus", async () => {
    vi.stubGlobal("window", {
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    let activeConfig: { enabled: boolean; intervalMinutes: number; target: TestConfig | null } = {
      enabled: true,
      intervalMinutes: 30,
      target: { endpoint: "https://dav.example.com" },
    };
    const secretsDeferred = deferred<{ enabled: boolean; hasSavedPassphrase: boolean }>();
    const upload = vi.fn(async () => ({ bytes: 128 }));
    const recordSuccess = vi.fn();
    const writeLastUploadAt = vi.fn();

    const adapter: FileSnapshotAutoUploadAdapter<TestConfig> = {
      logTag: "webdav",
      storageKeys: ["dbx-webdav-endpoint"],
      configChangedEvent: "dbx:webdav-auto-upload-config-changed",
      readConfig: () => activeConfig,
      targetKey: (cfg) => cfg.endpoint,
      readLastUploadAt: () => null,
      writeLastUploadAt,
      readSelection: () => undefined,
      recordSuccess,
      secretsStatus: () => secretsDeferred.promise,
      upload,
    };

    const { schedule, runAutoUpload } = useFileSnapshotAutoUpload(adapter);
    const runPromise = runAutoUpload();

    activeConfig = { enabled: false, intervalMinutes: 30, target: null };
    schedule();
    secretsDeferred.resolve({ enabled: false, hasSavedPassphrase: false });

    expect(await runPromise).toBe(false);
    expect(upload).not.toHaveBeenCalled();
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(writeLastUploadAt).not.toHaveBeenCalled();
  });

  it("skips writing back sync records when configuration is cleared during upload", async () => {
    vi.stubGlobal("window", {
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    let activeConfig: { enabled: boolean; intervalMinutes: number; target: TestConfig | null } = {
      enabled: true,
      intervalMinutes: 30,
      target: { endpoint: "https://dav.example.com" },
    };
    const uploadDeferred = deferred<Record<string, unknown>>();
    const upload = vi.fn(() => uploadDeferred.promise);
    const recordSuccess = vi.fn();
    const writeLastUploadAt = vi.fn();

    const adapter: FileSnapshotAutoUploadAdapter<TestConfig> = {
      logTag: "webdav",
      storageKeys: ["dbx-webdav-endpoint"],
      configChangedEvent: "dbx:webdav-auto-upload-config-changed",
      readConfig: () => activeConfig,
      targetKey: (cfg) => cfg.endpoint,
      readLastUploadAt: () => null,
      writeLastUploadAt,
      readSelection: () => undefined,
      recordSuccess,
      secretsStatus: async () => ({ enabled: false, hasSavedPassphrase: false }),
      upload,
    };

    const { schedule, runAutoUpload } = useFileSnapshotAutoUpload(adapter);
    const runPromise = runAutoUpload();

    await Promise.resolve();
    activeConfig = { enabled: false, intervalMinutes: 30, target: null };
    schedule();
    uploadDeferred.resolve({ bytes: 256 });

    expect(await runPromise).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(writeLastUploadAt).not.toHaveBeenCalled();
  });

  it("records old target completion when switching to another target during upload", async () => {
    vi.stubGlobal("window", {
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const targetA: TestConfig = { endpoint: "https://dav.a.example.com" };
    const targetB: TestConfig = { endpoint: "https://dav.b.example.com" };
    let activeConfig: { enabled: boolean; intervalMinutes: number; target: TestConfig | null } = {
      enabled: true,
      intervalMinutes: 30,
      target: targetA,
    };
    const uploadDeferred = deferred<Record<string, unknown>>();
    const upload = vi.fn(() => uploadDeferred.promise);
    const recordSuccess = vi.fn();
    const writeLastUploadAt = vi.fn();

    const adapter: FileSnapshotAutoUploadAdapter<TestConfig> = {
      logTag: "webdav",
      storageKeys: ["dbx-webdav-endpoint"],
      configChangedEvent: "dbx:webdav-auto-upload-config-changed",
      readConfig: () => activeConfig,
      targetKey: (cfg) => cfg.endpoint,
      readLastUploadAt: () => null,
      writeLastUploadAt,
      readSelection: () => undefined,
      recordSuccess,
      secretsStatus: async () => ({ enabled: false, hasSavedPassphrase: false }),
      upload,
    };

    const { schedule, runAutoUpload } = useFileSnapshotAutoUpload(adapter);
    const runPromise = runAutoUpload();

    await Promise.resolve();
    activeConfig = { enabled: true, intervalMinutes: 60, target: targetB };
    schedule();
    uploadDeferred.resolve({ bytes: 256 });

    expect(await runPromise).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(recordSuccess).toHaveBeenCalledWith(targetA);
    expect(writeLastUploadAt).toHaveBeenCalledWith(targetA, expect.any(Number), false);
  });

  it("skips writing back sync records when configuration is cleared and replaced with another target during upload", async () => {
    vi.stubGlobal("window", {
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const targetA: TestConfig = { endpoint: "https://dav.a.example.com" };
    const targetB: TestConfig = { endpoint: "https://dav.b.example.com" };
    let activeConfig: { enabled: boolean; intervalMinutes: number; target: TestConfig | null } = {
      enabled: true,
      intervalMinutes: 30,
      target: targetA,
    };
    const uploadDeferred = deferred<Record<string, unknown>>();
    const upload = vi.fn(() => uploadDeferred.promise);
    const recordSuccess = vi.fn();
    const writeLastUploadAt = vi.fn();

    const adapter: FileSnapshotAutoUploadAdapter<TestConfig> = {
      logTag: "webdav",
      storageKeys: ["dbx-webdav-endpoint"],
      configChangedEvent: "dbx:webdav-auto-upload-config-changed",
      readConfig: () => activeConfig,
      targetKey: (cfg) => cfg.endpoint,
      readLastUploadAt: () => null,
      writeLastUploadAt,
      readSelection: () => undefined,
      recordSuccess,
      secretsStatus: async () => ({ enabled: false, hasSavedPassphrase: false }),
      upload,
    };

    const { schedule, runAutoUpload } = useFileSnapshotAutoUpload(adapter);
    const runPromise = runAutoUpload();

    await Promise.resolve();
    activeConfig = { enabled: false, intervalMinutes: 30, target: null };
    schedule();
    activeConfig = { enabled: false, intervalMinutes: 30, target: targetB };
    schedule();
    uploadDeferred.resolve({ bytes: 256 });

    expect(await runPromise).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(writeLastUploadAt).not.toHaveBeenCalled();
  });
});
