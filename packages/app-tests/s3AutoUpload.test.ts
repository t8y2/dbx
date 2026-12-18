import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useS3AutoUpload } from "@/composables/useS3AutoUpload";
import { readS3AutoUploadConfig, readS3LastUploadAt, s3SyncTarget, writeS3LastUploadAt } from "@/lib/s3/s3AutoUploadConfig";
import { readWebDavLastUploadAt } from "@/lib/webdav/webdavAutoUploadConfig";

const { webdavSyncSecretsStatusMock, s3SyncUploadMock } = vi.hoisted(() => ({
  webdavSyncSecretsStatusMock: vi.fn(),
  s3SyncUploadMock: vi.fn(),
}));

vi.mock("vue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue")>();
  return {
    ...actual,
    onMounted: (hook: () => void) => hook(),
    onUnmounted: vi.fn(),
  };
});

vi.mock("@/lib/backend/api", () => ({
  webdavSyncSecretsStatus: webdavSyncSecretsStatusMock,
  s3SyncUpload: s3SyncUploadMock,
}));

function installLocalStorage() {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

let restoreLocalStorage: (() => void) | undefined;
let restoreWindow: (() => void) | undefined;

function installWindow() {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const listeners = new Map<string, Set<(event: Event) => void>>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: (type: string, listener: (event: Event) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: (event: Event) => void) => {
        listeners.get(type)?.delete(listener);
      },
      dispatchEvent: (event: Event) => {
        listeners.get(event.type)?.forEach((listener) => listener(event));
        return true;
      },
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  webdavSyncSecretsStatusMock.mockResolvedValue({ enabled: false, hasSavedPassphrase: false });
  s3SyncUploadMock.mockResolvedValue({ bytes: 42, bucket: "dbx-backup", objectKey: "DBX/sync/snapshot.json" });
  restoreLocalStorage = installLocalStorage();
  restoreWindow = installWindow();
  setActivePinia(createPinia());
});

afterEach(() => {
  restoreWindow?.();
  restoreWindow = undefined;
  restoreLocalStorage?.();
  restoreLocalStorage = undefined;
  vi.useRealTimers();
  vi.clearAllMocks();
});

function configureS3(extra: Record<string, string> = {}) {
  localStorage.setItem("dbx-s3-endpoint", " http://127.0.0.1:9000 ");
  localStorage.setItem("dbx-s3-bucket", " dbx-backup ");
  localStorage.setItem("dbx-s3-access-key-id", " AKID ");
  localStorage.setItem("dbx-s3-force-path-style", "true");
  localStorage.setItem("dbx-s3-auto-upload-enabled", "true");
  localStorage.setItem("dbx-s3-auto-upload-interval-minutes", "1");
  for (const [key, value] of Object.entries(extra)) localStorage.setItem(key, value);
}

test("reads normalized S3 auto-upload config and requires bucket plus access key", () => {
  configureS3({ "dbx-s3-auto-upload-interval-minutes": "0" });
  const config = readS3AutoUploadConfig();
  assert.equal(config.enabled, true);
  assert.equal(config.intervalMinutes, 1);
  assert.deepEqual(config.s3Config, {
    endpoint: "http://127.0.0.1:9000",
    region: undefined,
    bucket: "dbx-backup",
    accessKeyId: "AKID",
    objectKey: "DBX/sync/snapshot.json",
    forcePathStyle: true,
  });

  localStorage.setItem("dbx-s3-access-key-id", " ");
  assert.equal(readS3AutoUploadConfig().s3Config, null);
});

test("uploads S3 snapshots on schedule without sending a secret from the frontend", async () => {
  configureS3();
  useS3AutoUpload();

  await vi.advanceTimersByTimeAsync(60_000);

  assert.equal(s3SyncUploadMock.mock.calls.length, 1);
  const [config, , passphrase, includeSecrets] = s3SyncUploadMock.mock.calls[0];
  assert.equal(config.bucket, "dbx-backup");
  assert.equal(config.secretAccessKey, undefined);
  assert.equal(passphrase, undefined);
  assert.equal(includeSecrets, false);
  assert.ok(readS3LastUploadAt(config));

  localStorage.setItem("dbx-s3-auto-upload-enabled", "false");
  window.dispatchEvent(new Event("dbx:s3-auto-upload-config-changed"));
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(s3SyncUploadMock.mock.calls.length, 1);
});

test("keeps S3 upload timestamps separate per target and from WebDAV", () => {
  configureS3();
  const config = readS3AutoUploadConfig().s3Config!;
  writeS3LastUploadAt(config, 1_000, false);

  assert.equal(readS3LastUploadAt(config), 1_000);
  assert.equal(readS3LastUploadAt({ ...config, objectKey: "DBX/other.json" }), null);
  assert.notEqual(s3SyncTarget(config), s3SyncTarget({ ...config, bucket: "other" }));
  assert.equal(readWebDavLastUploadAt({ endpoint: "http://127.0.0.1:9000" }), null);
});
