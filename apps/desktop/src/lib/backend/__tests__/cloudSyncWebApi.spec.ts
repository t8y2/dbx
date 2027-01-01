import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

describe("WebDAV sync API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function stubFetch(response: unknown = undefined) {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(response),
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function lastCall(fetchMock: ReturnType<typeof stubFetch>): { url: string; body: Record<string, unknown> } {
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return { url, body: JSON.parse(String(init.body)) as Record<string, unknown> };
  }

  it("rejects credential reset in web mode without issuing HTTP requests", async () => {
    const fetchMock = stubFetch();
    const { migrationPrepareCredentialReset, migrationResetCredentials } = await import("@/lib/backend/http");
    await expect(migrationPrepareCredentialReset()).rejects.toThrow("Windows desktop");
    await expect(migrationResetCredentials("token", true)).rejects.toThrow("Windows desktop");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const config = {
    endpoint: "https://dav.example.com/remote.php/dav/files/alice/",
    username: "alice",
    password: "app-password",
    remotePath: "DBX/sync/snapshot.json",
  };

  it("routes WebDAV connectivity and saved-password operations through the Web backend", async () => {
    const fetchMock = stubFetch({ hasSavedPassword: true });
    const { forgetWebdavSavedPassword, saveWebdavSavedPassword, webdavPasswordStatus, webdavSyncTest } = await import("@/lib/backend/http");

    await webdavSyncTest(config);
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/webdav/test", body: { config } });

    await expect(webdavPasswordStatus(config)).resolves.toEqual({ hasSavedPassword: true });
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/webdav/password-status", body: { config } });

    await saveWebdavSavedPassword(config, "saved-password");
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/webdav/save-password", body: { config, password: "saved-password" } });

    await forgetWebdavSavedPassword(config);
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/webdav/forget-password", body: { config } });
  });

  it("routes WebDAV secret preferences and snapshot transfers through the Web backend", async () => {
    const fetchMock = stubFetch({ bytes: 42, remotePath: config.remotePath });
    const { forgetWebdavSyncSecretsPassphrase, saveWebdavSyncSecretsPreference, webdavSyncDownload, webdavSyncSecretsStatus, webdavSyncUpload } = await import("@/lib/backend/http");

    await webdavSyncSecretsStatus();
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/webdav/sync-secrets-status", body: {} });

    await saveWebdavSyncSecretsPreference(true, "sync-passphrase");
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/webdav/save-sync-secrets-preference",
      body: { enabled: true, passphrase: "sync-passphrase" },
    });

    await forgetWebdavSyncSecretsPassphrase();
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/webdav/forget-sync-secrets-passphrase", body: {} });

    const editorSettings = { theme: "dark" };
    await webdavSyncUpload(config, editorSettings, "sync-passphrase", true);
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/webdav/upload",
      body: { config, editorSettings, secretsPassphrase: "sync-passphrase", includeSecrets: true },
    });

    await webdavSyncDownload(config, "sync-passphrase", true);
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/webdav/download",
      body: { config, secretsPassphrase: "sync-passphrase", restoreSecrets: true },
    });
  });

  it("forwards SQL library inspection and revision guards through both transports", async () => {
    const fetchMock = stubFetch({});
    const target = { ...config, remotePath: config.remotePath + ".sql-library.json" };
    const present = { kind: "present" as const, etag: '"one"', digest: "a".repeat(64) };
    const missing = { kind: "missing" as const };
    for (const transport of [await import("@/lib/backend/http"), await import("@/lib/backend/tauri")]) {
      await transport.webdavSyncInspect(target, undefined, true);
      await transport.webdavSyncUpload(target, undefined, undefined, false, undefined, missing);
      await transport.webdavSyncDownload(target, undefined, false, undefined, present);
    }

    const expected = [
      ["inspect", { config: target, sqlLibrary: true }],
      ["upload", { config: target, includeSecrets: false, sqlLibraryRevision: missing }],
      ["download", { config: target, restoreSecrets: false, sqlLibraryRevision: present }],
    ] as const;
    for (const [i, [action, body]] of expected.entries()) {
      const [url, request] = fetchMock.mock.calls[i] as [string, RequestInit];
      expect(url).toBe("/api/cloud-sync/webdav/" + action);
      expect(JSON.parse(String(request.body))).toEqual(body);
      expect(invoke).toHaveBeenNthCalledWith(i + 1, "webdav_sync_" + action, expect.objectContaining(body));
    }
  });

  it("requests a selectable catalog and sends the selected snapshot items", async () => {
    const fetchMock = stubFetch({ connections: [{ id: "db-1", label: "Production" }] });
    const { cloudSyncLocalCatalog, webdavSyncInspect, webdavSyncUpload, webdavSyncDownload } = await import("@/lib/backend/http");
    const editorSettings = { theme: "dark" };
    const catalog = await cloudSyncLocalCatalog(editorSettings);
    expect(catalog.connections).toEqual([{ id: "db-1", label: "Production" }]);
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/catalog/local", body: { editorSettings } });

    await webdavSyncInspect(config, "sync-password");
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/webdav/inspect",
      body: { config, secretsPassphrase: "sync-password" },
    });

    const selection = {
      connections: ["db-1"],
      connectionSecrets: ["db-1"],
      tunnelProfiles: [],
      tunnelSecrets: [],
      savedSqlFolders: [],
      savedSqlFiles: [],
      desktopSettings: ["iconTheme"],
      editorSettings: ["theme"],
      aiConfigs: [],
      pluginUiStorage: [],
      sidebarLayout: false,
      pinnedTreeNodeIds: false,
      includeSecrets: true,
      syncCredentials: false,
    };
    await webdavSyncUpload(config, editorSettings, "sync-password", true, selection);
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/webdav/upload",
      body: { config, editorSettings, secretsPassphrase: "sync-password", includeSecrets: true, selection },
    });

    await webdavSyncDownload(config, "sync-password", true, selection);
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/webdav/download",
      body: { config, secretsPassphrase: "sync-password", restoreSecrets: true, selection },
    });
  });

  it("accepts the migration cleanup endpoint's empty 204 response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { migrationCleanupBackups } = await import("@/lib/backend/http");

    await expect(migrationCleanupBackups()).resolves.toBeUndefined();
    expect(lastCall(fetchMock)).toEqual({ url: "/api/migration/cleanup-backups", body: {} });
  });

  it("forwards explicit migration status retries to the Web backend", async () => {
    const fetchMock = stubFetch({});
    const { migrationStatus } = await import("@/lib/backend/http");

    await migrationStatus();
    await migrationStatus(true);

    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/migration/status");
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/migration/status?retry=true");
  });
});

describe("GitLab snippet sync HTTP API", () => {
  it("passes the selected instance to settings, ID, and transfer requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({}) });
    vi.stubGlobal("fetch", fetchMock);
    const { snippetSyncSettings, saveSnippetSyncId, initializeSnippetSyncId, snippetSyncTest } = await import("@/lib/backend/http");
    const instanceUrl = "https://gitlab.example.com";
    await snippetSyncSettings("gitlab", instanceUrl);
    let [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe("/api/cloud-sync/snippet/settings");
    expect(JSON.parse(String(init.body))).toEqual({ provider: "gitlab", instanceUrl });

    await saveSnippetSyncId("gitlab", "42", instanceUrl);
    [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe("/api/cloud-sync/snippet/save-id");
    expect(JSON.parse(String(init.body))).toEqual({ provider: "gitlab", snippetId: "42", instanceUrl });

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => false });
    expect(await initializeSnippetSyncId("gitlab", "43", instanceUrl)).toBe(false);
    [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe("/api/cloud-sync/snippet/initialize-id");
    expect(JSON.parse(String(init.body))).toEqual({ provider: "gitlab", snippetId: "43", instanceUrl });

    await snippetSyncTest({ provider: "gitlab", instanceUrl, token: "test-token" });
    [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(url).toBe("/api/cloud-sync/snippet/test");
    expect(JSON.parse(String(init.body))).toEqual({ config: { provider: "gitlab", instanceUrl, token: "test-token" } });
    vi.unstubAllGlobals();
  });
});

describe("S3 sync HTTP API", () => {
  const config = {
    endpoint: "http://127.0.0.1:9000",
    region: "us-east-1",
    bucket: "dbx-backup",
    accessKeyId: "AKID",
    secretAccessKey: "secret",
    objectKey: "DBX/sync/snapshot.zip",
    forcePathStyle: true,
  };

  function stubFetch(response: unknown = undefined) {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue(response) });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function lastCall(fetchMock: ReturnType<typeof stubFetch>): { url: string; body: Record<string, unknown> } {
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return { url, body: JSON.parse(String(init.body)) as Record<string, unknown> };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("routes S3 connectivity and saved-secret operations through the Web backend", async () => {
    const fetchMock = stubFetch({ hasSavedSecret: true });
    const { forgetS3SavedSecret, s3SecretStatus, s3SyncTest, saveS3SavedSecret } = await import("@/lib/backend/http");

    await s3SyncTest(config);
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/s3/test", body: { config } });

    await expect(s3SecretStatus(config)).resolves.toEqual({ hasSavedSecret: true });
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/s3/secret-status", body: { config } });

    await saveS3SavedSecret(config, "saved-secret");
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/s3/save-secret", body: { config, secretAccessKey: "saved-secret" } });

    await forgetS3SavedSecret(config);
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/s3/forget-secret", body: { config } });
  });

  it("routes S3 snapshot transfers through the Web backend", async () => {
    const fetchMock = stubFetch({ bytes: 42, bucket: config.bucket, objectKey: config.objectKey });
    const { s3SyncDownload, s3SyncInspect, s3SyncUpload } = await import("@/lib/backend/http");
    const editorSettings = { theme: "dark" };

    await s3SyncUpload(config, editorSettings, "sync-passphrase", true);
    expect(lastCall(fetchMock)).toEqual({
      url: "/api/cloud-sync/s3/upload",
      body: { config, editorSettings, secretsPassphrase: "sync-passphrase", includeSecrets: true },
    });

    await s3SyncInspect(config, "sync-passphrase");
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/s3/inspect", body: { config, secretsPassphrase: "sync-passphrase" } });

    await s3SyncDownload(config, "sync-passphrase", false);
    expect(lastCall(fetchMock)).toEqual({ url: "/api/cloud-sync/s3/download", body: { config, secretsPassphrase: "sync-passphrase", restoreSecrets: false } });
  });
});
