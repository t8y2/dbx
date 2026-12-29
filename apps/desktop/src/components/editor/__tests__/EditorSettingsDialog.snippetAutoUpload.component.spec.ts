// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import { markSnippetAutoUploadProtected, readSnippetAutoUploadConfig, readSnippetAutoUploadSelection, readSnippetLastSuccessfulUpload, snippetRemoteContentHashKey, writeSnippetAutoUploadFields, writeSnippetRemoteContentHash } from "@/lib/cloudSync/snippetAutoUploadConfig";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

const api = vi.hoisted(() => ({ snippetSyncSettings: vi.fn(), saveSnippetSyncId: vi.fn(), initializeSnippetSyncId: vi.fn(), snippetSyncUpload: vi.fn(), snippetSyncDownload: vi.fn(), retrySnippetLegacyCleanup: vi.fn() }));

vi.mock("@/components/editor/CloudSyncSelectionDialog.vue", () => ({
  default: {
    props: ["open"],
    emits: ["confirm"],
    setup(props: { open: boolean }, { emit }: { emit: (event: string, value: unknown) => void }) {
      return () => h("button", { id: "confirm-sync", disabled: !props.open, onClick: () => emit("confirm", { includeSecrets: false }) });
    },
  },
}));
vi.mock("@/lib/backend/tauriRuntime", async (load) => ({ ...(await load<typeof import("@/lib/backend/tauriRuntime")>()), isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  loadAiConfigs: async () => [],
  loadAiConfig: async () => null,
  loadAiChatSelection: async () => null,
  loadDesktopSettings: async () => null,
  loadMcpGlobalPolicy: async () => ({}),
  ...api,
  cloudSyncLocalCatalog: async () => ({}),
  snippetSyncInspect: async () => ({}),
  snippetTokenStatus: async () => ({ hasSavedToken: true }),
  snippetPassphraseStatus: async () => ({ hasSavedPassphrase: true }),
}));

const target = ["github", undefined, "42"] as const;
async function withSettings(test: (host: HTMLElement, checkbox: HTMLInputElement) => Promise<void>, legacyCleanupRequiredId?: string) {
  localStorage.setItem("dbx-sync-method", "snippet");
  api.snippetSyncSettings.mockResolvedValue({ snippetId: "42", legacyCleanupRequiredId });
  writeSnippetRemoteContentHash(...target, "v1");
  writeSnippetAutoUploadFields("github", undefined, { enabled: true, intervalMinutes: 5 });
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: "sync" }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: { settings: { syncSnippetUploadSuccess: "Uploaded to {id}", syncSnippetMigrateLegacyCreated: "Created {id}" } } } }));
  const host = document.createElement("div");
  document.body.append(host);
  try {
    app.mount(host);
    // 首次加载要先完成其他设置的初始化，再检查同步目标的回填。
    await vi.waitFor(() => expect(api.snippetSyncSettings).toHaveBeenCalled(), { timeout: 3000 });
    await vi.waitFor(() => expect(host.querySelector<HTMLInputElement>("#snippet-sync-id")?.value).toBe("42"));
    const section = host.querySelector("#snippet-auto-upload-interval")!.closest(".settings-item")!;
    const checkbox = section.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(checkbox.checked).toBe(true);
    await test(host, checkbox);
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  }
}

it("keeps another window's saved target when importing an older local ID", async () => {
  localStorage.setItem("dbx-snippet-id-github", "41");
  api.snippetSyncSettings.mockResolvedValueOnce({});
  api.initializeSnippetSyncId.mockResolvedValueOnce(false);
  await withSettings(async (host) => {
    expect(api.initializeSnippetSyncId).toHaveBeenCalledWith("github", "41");
    expect(api.saveSnippetSyncId).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>("#snippet-sync-id")?.value).toBe("42");
    expect(localStorage.getItem("dbx-snippet-id-github")).toBeNull();
  });
});

it("tracks protection and automatic upload changes made in another window", async () => {
  await withSettings(async (host, checkbox) => {
    markSnippetAutoUploadProtected(...target, "v1");
    const key = "dbx-snippet-auto-upload-enabled-github-default";
    localStorage.setItem(key, "false");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "false" }));
    await nextTick();
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(true);
    expect(host.textContent).toContain("settings.syncSnippetAutoUploadProtected");

    // Replacing the protected snapshot removes the explanation, without opting
    // the user back in. Removing the baseline still requires a manual sync.
    const hashKey = snippetRemoteContentHashKey(...target);
    localStorage.setItem(hashKey, "v2");
    window.dispatchEvent(new StorageEvent("storage", { key: hashKey, newValue: "v2" }));
    await nextTick();
    expect(host.textContent).not.toContain("settings.syncSnippetAutoUploadProtected");
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(false);
    localStorage.removeItem(hashKey);
    window.dispatchEvent(new StorageEvent("storage", { key: hashKey, newValue: null }));
    await nextTick();
    expect(checkbox.disabled).toBe(true);
  });
});

it("shows a same-window pause even when the saved ID recheck fails and cannot disable the instance", async () => {
  await withSettings(async (host, checkbox) => {
    markSnippetAutoUploadProtected(...target, "v1");
    await nextTick();
    expect(host.textContent).toContain("settings.syncSnippetAutoUploadProtected");
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(true);
    expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  });
});

function settingsButton(host: HTMLElement, key: string) {
  return Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.trim() === key)!;
}

function mockSavedTarget() {
  const settings: { snippetId?: string; legacyCleanupRequiredId?: string } = { snippetId: "42" };
  api.snippetSyncSettings.mockImplementation(async () => ({ ...settings }));
  api.saveSnippetSyncId.mockImplementation(async (_provider: string, value?: string) => {
    settings.snippetId = value;
  });
  api.initializeSnippetSyncId.mockImplementation(async (_provider: string, value: string) => {
    if (settings.snippetId) return false;
    settings.snippetId = value;
    return true;
  });
  return settings;
}

async function beginSelection(host: HTMLElement, key = "settings.syncUpload") {
  settingsButton(host, key).click();
  const confirm = host.querySelector<HTMLButtonElement>("#confirm-sync")!;
  await vi.waitFor(() => expect(confirm.disabled).toBe(false));
  return confirm;
}

it("keeps a newly created ID visible without persisting it over another window's target", async () => {
  await withSettings(async (host) => {
    const id = host.querySelector<HTMLInputElement>("#snippet-sync-id")!;
    id.value = "";
    id.dispatchEvent(new Event("input"));
    await nextTick();
    const settings = mockSavedTarget();
    const confirm = await beginSelection(host);
    expect(settings.snippetId).toBeUndefined();
    settings.snippetId = "44";
    api.snippetSyncUpload.mockResolvedValue({ provider: "github", snippetId: "43", bytes: 1, remoteContentHash: "v2", encryptedSecretsPresent: false });
    confirm.click();
    await vi.waitFor(() => expect(host.textContent?.includes("Uploaded to 43")).toBe(true));
    expect(settings.snippetId).toBe("44");
    expect(id.value).toBe("");
    expect(api.saveSnippetSyncId).not.toHaveBeenCalledWith("github", "43", undefined);
  });
});

it.each(["empty", "changed", "unavailable"])("keeps the upload receipt and only adopts a new ID if the target is still empty (%s)", async (state) => {
  await withSettings(async (host) => {
    const id = host.querySelector<HTMLInputElement>("#snippet-sync-id")!;
    id.value = "";
    id.dispatchEvent(new Event("input"));
    await nextTick();
    const settings = mockSavedTarget();
    const confirm = await beginSelection(host);
    expect(settings.snippetId).toBeUndefined();
    api.snippetSyncSettings.mockImplementationOnce(async () => {
      const snapshot = { ...settings };
      // Another window saves after the backend has read the old selection.
      if (state === "changed") settings.snippetId = "44";
      return snapshot;
    });
    if (state === "unavailable") api.initializeSnippetSyncId.mockRejectedValueOnce(new Error("offline"));
    api.snippetSyncUpload.mockResolvedValue({ provider: "github", snippetId: "43", bytes: 1, remoteContentHash: "v2", encryptedSecretsPresent: false });
    confirm.click();
    await vi.waitFor(() => expect(host.textContent?.includes("Uploaded to 43")).toBe(true));
    expect(api.initializeSnippetSyncId).toHaveBeenCalledWith("github", "43", undefined);
    expect(api.saveSnippetSyncId).not.toHaveBeenCalledWith("github", "43", undefined);
    const adopted = state === "empty";
    expect(settings.snippetId).toBe(adopted ? "43" : state === "changed" ? "44" : undefined);
    expect(id.value).toBe(adopted ? "43" : "");
    expect(readSnippetAutoUploadSelection("github")).toEqual(adopted ? { includeSecrets: false } : undefined);
    expect(!!readSnippetLastSuccessfulUpload("github", undefined, "43")).toBe(adopted);
    expect(localStorage.getItem(snippetRemoteContentHashKey("github", undefined, "43"))).toBe(adopted ? "v2" : null);
  });
});

async function offerMigration(host: HTMLElement) {
  vi.stubGlobal("confirm", () => true);
  api.snippetSyncUpload.mockRejectedValueOnce(new Error("This snippet contains a legacy unencrypted DBX snapshot."));
  (await beginSelection(host)).click();
  await vi.waitFor(() => expect(host.querySelector("#snippet-sync-secrets-passphrase")).not.toBeNull());
}

it("submits a legacy verification password without opting into local secret export and pauses for the protected replacement", async () => {
  await withSettings(async (host, checkbox) => {
    await offerMigration(host);
    const field = host.querySelector<HTMLInputElement>("#snippet-sync-secrets-passphrase")!;
    field.value = "legacy-pass";
    field.dispatchEvent(new Event("input"));
    await nextTick();
    api.snippetSyncUpload.mockImplementationOnce(async () => {
      api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
      return { provider: "github", snippetId: "43", bytes: 1, remoteContentHash: "v2", encryptedSecretsPresent: true };
    });
    settingsButton(host, "settings.syncSnippetMigrateLegacy").click();
    await vi.waitFor(() => expect(host.querySelector<HTMLInputElement>("#snippet-sync-id")?.value).toBe("43"));
    const request = api.snippetSyncUpload.mock.lastCall!;
    expect(request[0]).toMatchObject({ snippetId: "42", replaceLegacySnippet: true });
    expect(request.slice(3, 5)).toEqual([false, "legacy-pass"]);
    expect(host.textContent).toContain("settings.syncSnippetAutoUploadProtected");
    expect(checkbox.disabled).toBe(true);
    expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  });
});

it("does not save the old provider or ID again when confirming a download", async () => {
  await withSettings(async (host) => {
    const settings = mockSavedTarget();
    const confirm = await beginSelection(host, "settings.syncDownload");
    settings.snippetId = "44";
    localStorage.setItem("dbx-snippet-provider", "gitlab");
    api.snippetSyncDownload.mockRejectedValueOnce(new Error("offline"));
    confirm.click();
    await vi.waitFor(() => expect(host.textContent).toContain("offline"));
    expect(settings.snippetId).toBe("44");
    expect(localStorage.getItem("dbx-snippet-provider")).toBe("gitlab");
  });
});

it("reports a completed upload without authorizing the previous automatic selection when the saved ID read fails", async () => {
  await withSettings(async (host) => {
    const confirm = await beginSelection(host);
    api.snippetSyncSettings.mockRejectedValueOnce(new Error("settings unavailable"));
    api.snippetSyncUpload.mockResolvedValue({ provider: "github", snippetId: "42", bytes: 1, remoteContentHash: "v2", encryptedSecretsPresent: false });
    confirm.click();
    await vi.waitFor(() => expect(host.textContent?.includes("Uploaded to 42")).toBe(true));
    expect(localStorage.getItem(snippetRemoteContentHashKey(...target))).toBe("v1");
  });
});

async function runLegacyAction(host: HTMLElement, action: string) {
  settingsButton(host, action).click();
  await nextTick();
  await vi.waitFor(() => expect(settingsButton(host, "settings.syncTest").disabled).toBe(false));
}

it("does not migrate an ID cleared in another window after the initial upload", async () => {
  await withSettings(async (host) => {
    const saved = mockSavedTarget();
    await offerMigration(host);
    saved.snippetId = undefined;
    await runLegacyAction(host, "settings.syncSnippetMigrateLegacy");
    expect(api.snippetSyncUpload).toHaveBeenCalledOnce();
    expect(saved.snippetId).toBeUndefined();
  });
});

it.each(["ID", "pending cleanup", "unchanged"])("checks the saved target and pending cleanup before retrying (%s)", async (change) => {
  await withSettings(async (host) => {
    const saved = mockSavedTarget();
    saved.snippetId = change === "ID" ? "44" : "42";
    saved.legacyCleanupRequiredId = change === "pending cleanup" ? "other" : "legacy";
    api.retrySnippetLegacyCleanup.mockResolvedValue({ snippetId: "42" });
    await runLegacyAction(host, "settings.syncSnippetRetryLegacyCleanup");
    expect(api.saveSnippetSyncId).not.toHaveBeenCalled();
    expect(api.retrySnippetLegacyCleanup).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
    if (change === "unchanged") {
      expect(api.retrySnippetLegacyCleanup).toHaveBeenCalledWith(expect.objectContaining({ snippetId: "42" }), "legacy");
      expect(host.textContent).toContain("settings.syncSnippetLegacyCleanupSuccess");
    }
  }, "legacy");
});

it("can retry an unchanged cleanup after the user intentionally cleared the selected ID", async () => {
  await withSettings(async (host) => {
    const input = host.querySelector<HTMLInputElement>("#snippet-sync-id")!;
    input.value = "";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    api.snippetSyncSettings.mockResolvedValue({ legacyCleanupRequiredId: "legacy" });
    api.retrySnippetLegacyCleanup.mockResolvedValue({});
    await runLegacyAction(host, "settings.syncSnippetRetryLegacyCleanup");
    expect(api.retrySnippetLegacyCleanup).toHaveBeenCalledOnce();
    expect(api.saveSnippetSyncId).not.toHaveBeenCalled();
  }, "legacy");
});

it("explains why migration stopped when another window switched providers", async () => {
  await withSettings(async (host) => {
    await offerMigration(host);
    api.saveSnippetSyncId.mockClear();
    localStorage.setItem("dbx-snippet-provider", "gitlab");
    await runLegacyAction(host, "settings.syncSnippetMigrateLegacy");
    expect(api.snippetSyncUpload).toHaveBeenCalledOnce();
    expect(api.saveSnippetSyncId).not.toHaveBeenCalled();
    expect(localStorage.getItem("dbx-snippet-provider")).toBe("gitlab");
    expect(host.textContent).toContain("settings.syncSnippetTargetChanged");
  });
});

it("explains a GitLab instance switch while cleanup is checking the saved ID", async () => {
  localStorage.setItem("dbx-snippet-provider", "gitlab");
  localStorage.setItem("dbx-gitlab-instance-url", "https://first.example");
  writeSnippetAutoUploadFields("gitlab", "https://first.example", { enabled: true, intervalMinutes: 5 });
  await withSettings(async (host) => {
    api.snippetSyncSettings.mockImplementationOnce(async () => {
      localStorage.setItem("dbx-gitlab-instance-url", "https://second.example");
      return { snippetId: "42", legacyCleanupRequiredId: "legacy" };
    });
    await runLegacyAction(host, "settings.syncSnippetRetryLegacyCleanup");
    expect(api.retrySnippetLegacyCleanup).not.toHaveBeenCalled();
    expect(api.saveSnippetSyncId).not.toHaveBeenCalled();
    expect(localStorage.getItem("dbx-gitlab-instance-url")).toBe("https://second.example");
    expect(host.textContent).toContain("settings.syncSnippetTargetChanged");
  }, "legacy");
});

it.each([undefined, "42"])("reports a replacement after a provider switch with cleanup pending for %s", async (legacyCleanupRequiredId) => {
  await withSettings(async (host) => {
    await offerMigration(host);
    api.snippetSyncUpload.mockImplementationOnce(async () => {
      localStorage.setItem("dbx-snippet-provider", "gitlab");
      api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
      return { provider: "github", snippetId: "43", bytes: 1, remoteContentHash: "v2", encryptedSecretsPresent: false, legacyCleanupRequiredId };
    });
    await runLegacyAction(host, "settings.syncSnippetMigrateLegacy");
    expect(host.textContent).toContain("Created 43");
    expect(host.textContent?.includes("settings.syncSnippetMigrateLegacyCleanupRequired")).toBe(!!legacyCleanupRequiredId);
    expect(host.textContent).toContain("settings.syncSnippetTargetChanged");
    expect(host.querySelector<HTMLInputElement>("#snippet-sync-id")?.value).toBe("42");
  });
});

it("does not report another cleanup as a failure of the confirmed operation", async () => {
  await withSettings(async (host) => {
    api.retrySnippetLegacyCleanup.mockResolvedValue({ snippetId: "42", legacyCleanupRequiredId: "different" });
    await runLegacyAction(host, "settings.syncSnippetRetryLegacyCleanup");
    expect(host.textContent).toContain("settings.syncSnippetTargetChanged");
    expect(host.textContent).not.toContain("settings.syncSnippetLegacyCleanupSuccess");
  }, "legacy");
});

it("reports an applied download after another window switches providers", async () => {
  await withSettings(async (host) => {
    vi.spyOn(useSettingsStore(), "updateDesktopSettings").mockResolvedValue(undefined);
    vi.spyOn(useSettingsStore(), "reloadAiConfigs").mockResolvedValue(undefined);
    vi.spyOn(useSavedSqlStore(), "reloadFromStorage").mockResolvedValue(undefined);
    vi.spyOn(useConnectionStore(), "initFromDisk").mockResolvedValue(undefined);
    vi.spyOn(useTunnelProfileStore(), "refresh").mockResolvedValue(undefined);
    const confirm = await beginSelection(host, "settings.syncDownload");
    api.snippetSyncDownload.mockImplementationOnce(async () => {
      localStorage.setItem("dbx-snippet-provider", "gitlab");
      return { summary: { provider: "github", snippetId: "42", bytes: 12, remoteContentHash: "v2" }, desktopSettings: {}, applySummary: { encryptedSecretsPresent: true, secretsApplied: false } };
    });
    confirm.click();
    await vi.waitFor(() => expect(useSettingsStore().reloadAiConfigs).toHaveBeenCalled());
    expect(host.textContent).toContain("settings.syncSnippetDownloadSuccess");
    expect(host.textContent).toContain("settings.syncSecretsSkipped");
    expect(localStorage.getItem("dbx-snippet-provider")).toBe("gitlab");
  });
});
