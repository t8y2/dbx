import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES,
  MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES,
  WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
  WEB_DAV_AUTO_UPLOAD_STORAGE_KEYS,
  WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY,
  WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY,
  WEB_DAV_REMEMBER_PASSWORD_STORAGE_KEY,
  clearWebDavConfig,
  clearWebDavLastUploadAt,
  formatWebDavAutoUploadInterval,
  normalizedWebDavAutoUploadInterval,
  readWebDavAutoUploadConfig,
  readWebDavBackupSelection,
  readWebDavLastSuccessfulSync,
  readWebDavLastUploadAt,
  readWebDavPasswordTargets,
  recordWebDavSyncSuccess,
  writeWebDavAutoUploadFields,
  writeWebDavBackupSelection,
  writeWebDavLastUploadAt,
  writeWebDavPasswordTargets,
} from "./webdavAutoUploadConfig";

const zhCnUnits = { minute: "分钟", hour: "小时", day: "天" };

describe("WebDAV auto-upload interval", () => {
  it("keeps configured intervals in minutes and accepts up to one year", () => {
    expect(normalizedWebDavAutoUploadInterval(90)).toBe(90);
    expect(normalizedWebDavAutoUploadInterval(MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES + 1)).toBe(MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES);
    expect(normalizedWebDavAutoUploadInterval("invalid")).toBe(DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES);
  });

  it.each([
    [30, "30 分钟", false],
    [60, "1 小时", false],
    [90, "1 小时 30 分钟", false],
    [95, "1 小时 35 分钟", false],
    [1439, "23 小时 59 分钟", false],
    [1440, "1 天", false],
    [1441, "1 天 1 分钟", false],
    [1530, "1 天 1 小时 30 分钟", false],
  ])("formats %i minutes as a readable interval", (minutes, interval, approximate) => {
    expect(formatWebDavAutoUploadInterval(minutes, "zh-CN", zhCnUnits)).toEqual({ interval, approximate });
  });
});

describe("WebDAV last successful sync", () => {
  const target = { endpoint: "https://example.com/dav", username: " user ", remotePath: " DBX/sync/snapshot.json " };
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("shows the last success only for the matching WebDAV target", () => {
    const completedAt = "2026-10-13T09:30:00.000Z";
    recordWebDavSyncSuccess(target, completedAt);

    expect(readWebDavLastSuccessfulSync({ ...target, username: "user", remotePath: "DBX/sync/snapshot.json" })).toBe(completedAt);
    expect(readWebDavLastSuccessfulSync({ ...target, remotePath: "DBX/other/snapshot.json" })).toBeNull();
  });

  it("ignores malformed saved status", () => {
    values.set(WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY, "not-json");

    expect(readWebDavLastSuccessfulSync(target)).toBeNull();
  });
});

describe("WebDAV last upload timestamp storage", () => {
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("reads null when last upload timestamp is not stored or invalid", () => {
    const config = { endpoint: "https://dav.example.com" };
    expect(readWebDavLastUploadAt(config)).toBeNull();

    values.set("dbx-webdav-last-upload-at", "0");
    expect(readWebDavLastUploadAt(config)).toBeNull();

    values.set("dbx-webdav-last-upload-at", "-123");
    expect(readWebDavLastUploadAt(config)).toBeNull();

    values.set("dbx-webdav-last-upload-at", "not-a-number");
    expect(readWebDavLastUploadAt(config)).toBeNull();

    values.set("dbx-webdav-last-upload-at", JSON.stringify({ other: "invalid" }));
    expect(readWebDavLastUploadAt(config)).toBeNull();
  });

  it("reads and writes last upload timestamp bound to target", () => {
    const config = { endpoint: "https://dav.example.com" };
    const now = 1_700_000_000_000;
    writeWebDavLastUploadAt(config, now, false);
    expect(readWebDavLastUploadAt(config)).toBe(now);

    clearWebDavLastUploadAt(config, false);
    expect(readWebDavLastUploadAt(config)).toBeNull();
  });

  it("isolates upload timestamps across different endpoints, usernames, and remote paths", () => {
    const targetA = { endpoint: "https://dav.one.example.com", username: "userA", remotePath: "a.json" };
    const targetB = { endpoint: "https://dav.two.example.com", username: "userA", remotePath: "a.json" };
    const targetC = { endpoint: "https://dav.one.example.com", username: "userB", remotePath: "a.json" };
    const targetD = { endpoint: "https://dav.one.example.com", username: "userA", remotePath: "b.json" };

    writeWebDavLastUploadAt(targetA, 1_000, false);
    writeWebDavLastUploadAt(targetB, 2_000, false);

    expect(readWebDavLastUploadAt(targetA)).toBe(1_000);
    expect(readWebDavLastUploadAt(targetB)).toBe(2_000);
    expect(readWebDavLastUploadAt(targetC)).toBeNull();
    expect(readWebDavLastUploadAt(targetD)).toBeNull();

    clearWebDavLastUploadAt(targetA, false);
    expect(readWebDavLastUploadAt(targetA)).toBeNull();
    expect(readWebDavLastUploadAt(targetB)).toBe(2_000);
  });

  it("does not leak last upload timestamp when WebDAV endpoint changes", () => {
    const initialConfig = {
      endpoint: "https://dav.one.example.com",
      remotePath: "DBX/sync/snapshot.json",
    };
    writeWebDavAutoUploadFields(initialConfig, { enabled: true, intervalMinutes: 60 });
    writeWebDavLastUploadAt(initialConfig, 1_700_000_000_000, false);
    expect(readWebDavLastUploadAt()).toBe(1_700_000_000_000);

    // Same endpoint and remote path - timestamp preserved
    writeWebDavAutoUploadFields(initialConfig, { enabled: true, intervalMinutes: 120 });
    expect(readWebDavLastUploadAt()).toBe(1_700_000_000_000);

    // Changed endpoint - active config timestamp is null for new endpoint
    const newConfig = { ...initialConfig, endpoint: "https://dav.two.example.com" };
    writeWebDavAutoUploadFields(newConfig, { enabled: true, intervalMinutes: 120 });
    expect(readWebDavLastUploadAt()).toBeNull();
    // Previous config still retains its timestamp
    expect(readWebDavLastUploadAt(initialConfig)).toBe(1_700_000_000_000);
  });

  it("clears all persisted WebDAV keys and disables auto-upload", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { dispatchEvent });
    const config = {
      endpoint: "https://dav.example.com/remote.php/dav/files/user/",
      username: "alice",
      userAgent: "DBX/1.0",
      remotePath: "custom/snapshot.json",
    };
    writeWebDavAutoUploadFields(config, { enabled: true, intervalMinutes: 45 });
    writeWebDavLastUploadAt(config, 1_700_000_000_000, false);
    recordWebDavSyncSuccess(config, "2026-12-26T00:00:00.000Z");
    writeWebDavBackupSelection({ connections: ["conn-1"], editorSettings: ["theme"], includeSecrets: false, syncCredentials: false });
    values.set(WEB_DAV_REMEMBER_PASSWORD_STORAGE_KEY, "true");
    writeWebDavPasswordTargets([config]);
    dispatchEvent.mockClear();

    clearWebDavConfig();

    for (const key of WEB_DAV_AUTO_UPLOAD_STORAGE_KEYS) {
      expect(values.has(key)).toBe(false);
    }
    expect(values.has(WEB_DAV_REMEMBER_PASSWORD_STORAGE_KEY)).toBe(false);
    expect(values.has(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY)).toBe(false);
    expect(values.has(WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY)).toBe(false);
    expect(readWebDavAutoUploadConfig()).toEqual({
      enabled: false,
      intervalMinutes: DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES,
      webDavConfig: null,
    });
    expect(readWebDavLastSuccessfulSync(config)).toBeNull();
    expect(readWebDavBackupSelection()).toBeUndefined();
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(dispatchEvent.mock.calls[0]?.[0]?.type).toBe(WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT);
  });

  it("persists sanitized password targets and ignores malformed entries", () => {
    writeWebDavPasswordTargets([{ endpoint: " https://dav.example.com ", username: " alice ", password: "secret", remotePath: " custom.json " }, { endpoint: "https://dav.example.com", username: "alice", remotePath: "custom.json" }, { endpoint: "" }]);

    expect(readWebDavPasswordTargets()).toEqual([
      {
        endpoint: "https://dav.example.com",
        username: "alice",
        remotePath: "custom.json",
      },
    ]);
    expect(values.get(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY)).not.toContain("secret");

    values.set(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY, "not-json");
    expect(readWebDavPasswordTargets()).toEqual([]);
  });

  it("keeps saved password targets available after the active WebDAV config is cleared", () => {
    const target = {
      endpoint: "https://dav.example.com/remote.php/dav/files/alice/",
      username: "alice",
      remotePath: "DBX/sync/snapshot.json",
    };

    writeWebDavPasswordTargets([target]);
    writeWebDavAutoUploadFields({ endpoint: "", username: "", userAgent: "", remotePath: "" }, { enabled: false, intervalMinutes: 30 });

    // A settings dialog opened after this write must still recover the target
    // so clearWebDavSettings can delete the backend credential.
    expect(readWebDavPasswordTargets()).toEqual([target]);
  });

  it("persists an emptied WebDAV endpoint so reload stays cleared", () => {
    const config = {
      endpoint: "https://dav.example.com/remote.php/dav/files/user/",
      username: "alice",
      remotePath: "DBX/sync/snapshot.json",
    };
    writeWebDavAutoUploadFields(config, { enabled: true, intervalMinutes: 60 });
    expect(readWebDavAutoUploadConfig().webDavConfig?.endpoint).toBe(config.endpoint);

    writeWebDavAutoUploadFields({ endpoint: "", username: "", userAgent: "", remotePath: "" }, { enabled: false, intervalMinutes: 60 });
    expect(readWebDavAutoUploadConfig()).toEqual({
      enabled: false,
      intervalMinutes: 60,
      webDavConfig: null,
    });
  });
});
