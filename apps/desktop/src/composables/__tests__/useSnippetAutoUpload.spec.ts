// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendDebugLog } from "@/lib/backend/debugLog";
import { isSnippetAutoUploadProtected, markSnippetAutoUploadProtected, readSnippetAutoUploadConfig, readSnippetRemoteContentHash, writeSnippetAutoUploadFields, writeSnippetRemoteContentHash } from "@/lib/cloudSync/snippetAutoUploadConfig";
import { snippetShortcutTarget, prepareManualSnippetSync, useSnippetAutoUpload } from "../useSnippetAutoUpload";

const api = vi.hoisted(() => ({ snippetSyncSettings: vi.fn(), initializeSnippetSyncId: vi.fn(), snippetTokenStatus: vi.fn(), snippetSyncUpload: vi.fn() }));
vi.mock("vue", () => ({ onMounted: () => {}, onUnmounted: () => {} }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("@/lib/backend/debugLog", () => ({ appendDebugLog: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({
  ...api,
  snippetPassphraseStatus: async () => ({ hasSavedPassphrase: true }),
}));

const instance = "https://gitlab.example";
const target = ["gitlab", instance, "42"] as const;
const account = { provider: "gitlab", instanceUrl: instance, snippetId: "42" } as const;
const manualResult = { provider: "gitlab", snippetId: "42", bytes: 100, unchanged: false, remoteContentHash: "v2" } as const;
const paused = "Automatic upload is paused because this snippet includes encrypted credentials. Use manual upload to keep the credentials protected.";

beforeEach(() => {
  localStorage.setItem("dbx-snippet-provider", "gitlab");
  localStorage.setItem("dbx-gitlab-instance-url", instance);
  writeSnippetRemoteContentHash(...target, "v1");
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: true, intervalMinutes: 5 });
  api.snippetSyncSettings.mockResolvedValue({ snippetId: "42" });
  api.snippetTokenStatus.mockResolvedValue({ hasSavedToken: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  writeSnippetRemoteContentHash(...target, undefined);
  localStorage.clear();
});

it("explains the pause only for the protected version and leaves its baseline intact", async () => {
  api.snippetSyncUpload.mockRejectedValue(new Error(paused));
  const { runSnippetAutoUpload } = useSnippetAutoUpload();
  await runSnippetAutoUpload();
  await runSnippetAutoUpload();
  expect(api.snippetSyncUpload).toHaveBeenCalledOnce();
  expect(readSnippetAutoUploadConfig()).toMatchObject({ enabled: false, intervalMinutes: 5 });
  expect(readSnippetRemoteContentHash(...target)).toBe("v1");
  expect(isSnippetAutoUploadProtected(...target)).toBe(true);
  writeSnippetRemoteContentHash("gitlab", instance, "43", "v1");
  writeSnippetRemoteContentHash("gitlab", "https://other.example", "42", "v1");
  expect(isSnippetAutoUploadProtected("gitlab", instance, "43")).toBe(false);
  expect(isSnippetAutoUploadProtected("gitlab", "https://other.example", "42")).toBe(false);

  writeSnippetRemoteContentHash(...target, "v1");
  expect(isSnippetAutoUploadProtected(...target)).toBe(true);
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: true, intervalMinutes: 15 });
  await runSnippetAutoUpload();
  expect(api.snippetSyncUpload).toHaveBeenCalledOnce();
  expect(readSnippetAutoUploadConfig()).toMatchObject({ enabled: false, intervalMinutes: 15 });
  writeSnippetRemoteContentHash(...target, "v2");
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  api.snippetSyncUpload.mockResolvedValue({ snippetId: "42", remoteContentHash: "v3" });
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: true, intervalMinutes: 15 });
  await runSnippetAutoUpload();
  expect(readSnippetRemoteContentHash(...target)).toBe("v3");
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it("keeps ordinary uploads enabled and uses the updated baseline on the next run", async () => {
  api.snippetSyncUpload.mockResolvedValue({ snippetId: "42", remoteContentHash: "v2" });
  const { runSnippetAutoUpload } = useSnippetAutoUpload();
  await runSnippetAutoUpload();
  await runSnippetAutoUpload();
  expect(api.snippetSyncUpload.mock.calls.map((args) => [args[3], args[6], args[7]])).toEqual([
    [false, "v1", true],
    [false, "v2", true],
  ]);
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
});

it.each(["instance", "snippet", "baseline"])("ignores a stale pause after switching %s", async (change) => {
  api.snippetSyncUpload.mockImplementation(async () => {
    if (change === "instance") {
      localStorage.setItem("dbx-gitlab-instance-url", "https://other.example");
      writeSnippetAutoUploadFields("gitlab", "https://other.example", { enabled: true, intervalMinutes: 12 });
    } else if (change === "snippet") {
      api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
    } else {
      writeSnippetRemoteContentHash(...target, "v2");
    }
    throw paused;
  });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  localStorage.setItem("dbx-gitlab-instance-url", instance);
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
});

it("does not mark a snapshot protected on unrelated storage errors", async () => {
  api.snippetSyncUpload.mockRejectedValue(new Error("Failed to read encrypted credentials from local storage"));
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it.each(["same", "changed"])("retains only the original protected version if rechecking the saved snippet fails (%s baseline)", async (baseline) => {
  api.snippetSyncUpload.mockImplementation(async () => {
    api.snippetSyncSettings.mockImplementationOnce(async () => {
      if (baseline === "changed") writeSnippetRemoteContentHash(...target, "v2");
      throw new Error("settings unavailable");
    });
    throw new Error(paused);
  });
  const { runSnippetAutoUpload } = useSnippetAutoUpload();
  await runSnippetAutoUpload();
  expect(appendDebugLog).toHaveBeenCalledWith("error", "[DBX][snippet:auto-upload:error]", { provider: "gitlab", message: paused });
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  expect(isSnippetAutoUploadProtected(...target)).toBe(baseline === "same");
  if (baseline === "same") {
    await runSnippetAutoUpload();
    expect(api.snippetSyncUpload).toHaveBeenCalledOnce();
    expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  }
});

it("does not upload if the current account changes while loading settings", async () => {
  api.snippetSyncSettings.mockImplementation(async () => {
    localStorage.setItem("dbx-snippet-provider", "github");
    return { snippetId: "42" };
  });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
});

it("does not upload the previous snippet if the saved ID changes during credential checks", async () => {
  writeSnippetRemoteContentHash("gitlab", instance, "43", "v1");
  api.snippetTokenStatus.mockImplementation(async () => {
    api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
    return { hasSavedToken: true };
  });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it.each(["failed with HTTP 404", "legacy unencrypted", "Snippet does not contain", "remote snippet changed since this device last synchronized", "missing hash"])("does not disable the next snippet on a stale response (%s)", async (reason) => {
  writeSnippetRemoteContentHash("gitlab", instance, "43", "v1");
  api.snippetSyncUpload.mockImplementation(async () => {
    api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
    if (reason === "missing hash") return { snippetId: "42" };
    throw new Error(reason);
  });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it("does not overwrite a newer protected baseline on a stale successful response", async () => {
  api.snippetSyncUpload.mockImplementation(async () => {
    writeSnippetRemoteContentHash(...target, "v3");
    markSnippetAutoUploadProtected(...target, "v3");
    return { snippetId: "42", remoteContentHash: "v2" };
  });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(readSnippetRemoteContentHash(...target)).toBe("v3");
  expect(isSnippetAutoUploadProtected(...target)).toBe(true);
});

function rejectStorageWrites(reject: (key: string, value: string, previous: string | null) => boolean) {
  const storage = localStorage;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.getItem(key),
    setItem(key: string, value: string) {
      if (reject(key, value, storage.getItem(key))) throw new DOMException("Storage full", "QuotaExceededError");
      storage.setItem(key, value);
    },
    removeItem: (key: string) => storage.removeItem(key),
  });
}

it.each(["-protected-", "-remote-hash-"])("keeps the pause visible if storage rejects writes to %s", async (keyPart) => {
  rejectStorageWrites((key) => key.includes(keyPart));
  api.snippetSyncUpload.mockRejectedValue(new Error(paused));
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  expect(isSnippetAutoUploadProtected(...target)).toBe(true);
  writeSnippetRemoteContentHash(...target, "v2");
  const updated = keyPart !== "-remote-hash-";
  expect(readSnippetRemoteContentHash(...target)).toBe(updated ? "v2" : "v1");
  expect(isSnippetAutoUploadProtected(...target)).toBe(!updated);
});

it("stops scheduling and keeps the explanation in memory when storage cannot grow", async () => {
  rejectStorageWrites((_, value, previous) => value.length > (previous?.length ?? 0));
  api.snippetSyncUpload.mockRejectedValue(new Error(paused));
  const { runSnippetAutoUpload } = useSnippetAutoUpload();
  await runSnippetAutoUpload();
  expect(readSnippetAutoUploadConfig()).toMatchObject({ enabled: false, intervalMinutes: 5 });
  expect(isSnippetAutoUploadProtected(...target)).toBe(true);
  api.snippetSyncSettings.mockClear();
  await runSnippetAutoUpload();
  expect(api.snippetSyncSettings).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  writeSnippetRemoteContentHash(...target, "v2");
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
});

it("can disable and re-enable ordinary uploads without losing the interval or baseline", async () => {
  api.snippetSyncUpload.mockResolvedValue({ snippetId: "42", remoteContentHash: "v2" });
  const { runSnippetAutoUpload } = useSnippetAutoUpload();
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: false, intervalMinutes: 12 });
  await runSnippetAutoUpload();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
  expect(readSnippetAutoUploadConfig()).toMatchObject({ enabled: false, intervalMinutes: 12 });
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: true, intervalMinutes: 12 });
  await runSnippetAutoUpload();
  expect(api.snippetSyncUpload.mock.calls[0][6]).toBe("v1");
  expect(readSnippetRemoteContentHash(...target)).toBe("v2");
  expect(readSnippetAutoUploadConfig()).toMatchObject({ enabled: true, intervalMinutes: 12 });
});

it("keeps a manually refreshed snapshot protected until a credential-free version replaces it", async () => {
  markSnippetAutoUploadProtected(...target, "v1");
  const recordUpload = prepareManualSnippetSync(account, () => account);
  expect(await recordUpload(manualResult, true)).toBe(true);
  expect(readSnippetRemoteContentHash(...target)).toBe("v2");
  expect(isSnippetAutoUploadProtected(...target)).toBe(true);
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  const recordDownload = prepareManualSnippetSync(account, () => account);
  expect(await recordDownload({ ...manualResult, remoteContentHash: "v3" }, false)).toBe(true);
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
});

it("recognizes a protected first upload when the service assigns the ID", async () => {
  const create = { ...account, snippetId: undefined };
  api.snippetSyncSettings.mockResolvedValue({});
  api.initializeSnippetSyncId.mockResolvedValueOnce(true);
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: false, intervalMinutes: 5 });
  const record = prepareManualSnippetSync(create, () => create);
  expect(await record({ ...manualResult, snippetId: "43" }, true)).toBe(true);
  expect(api.initializeSnippetSyncId).toHaveBeenCalledWith("gitlab", "43", instance);
  expect(isSnippetAutoUploadProtected("gitlab", instance, "43")).toBe(true);
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
});

it.each([true, false])("records a legacy replacement using its actual encryptedSecretsPresent=%s even with local secrets selected", async (encryptedSecretsPresent) => {
  const record = prepareManualSnippetSync({ ...account, replaceLegacySnippet: true }, () => account);
  const result = { ...manualResult, snippetId: "43", encryptedSecretsPresent, legacyCleanupRequiredId: "42" };
  api.snippetSyncSettings.mockResolvedValue({ snippetId: "43", legacyCleanupRequiredId: "42" });
  expect(await record(result, true)).toBe(true);
  expect(readSnippetRemoteContentHash(...target)).toBe("v1");
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
  expect(readSnippetRemoteContentHash("gitlab", instance, "43")).toBe("v2");
  expect(isSnippetAutoUploadProtected("gitlab", instance, "43")).toBe(encryptedSecretsPresent);
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  // The migrated version came from the provider. Don't overwrite it with local
  // data until this device is explicitly enabled for the replacement.
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
});

it.each(["source", "replacement", "saved ID", "selection"])("does not replace a newer %s or pause another snippet after a legacy migration", async (change) => {
  const record = prepareManualSnippetSync({ ...account, replaceLegacySnippet: true }, () => (change === "selection" ? { ...account, snippetId: "44" } : account));
  if (change === "source") writeSnippetRemoteContentHash(...target, "v3");
  if (change === "replacement") writeSnippetRemoteContentHash("gitlab", instance, "43", "v3");
  api.snippetSyncSettings.mockResolvedValue({ snippetId: change === "saved ID" ? "44" : "43" });
  expect(await record({ ...manualResult, snippetId: "43", encryptedSecretsPresent: true }, true)).toBe(false);
  if (change === "replacement") expect(readSnippetRemoteContentHash("gitlab", instance, "43")).toBe("v3");
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  expect(isSnippetAutoUploadProtected("gitlab", instance, "44")).toBe(false);
});

it("does not pause a different GitLab instance using the same snippet ID during migration", async () => {
  const other = "https://other.example";
  const record = prepareManualSnippetSync({ ...account, replaceLegacySnippet: true }, () => ({ ...account, instanceUrl: other }));
  api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
  localStorage.setItem("dbx-gitlab-instance-url", other);
  writeSnippetAutoUploadFields("gitlab", other, { enabled: true, intervalMinutes: 12 });
  expect(await record({ ...manualResult, snippetId: "43", encryptedSecretsPresent: true }, true)).toBe(false);
  expect(readSnippetAutoUploadConfig()).toMatchObject({ enabled: true, intervalMinutes: 12 });
  expect(readSnippetRemoteContentHash("gitlab", other, "43")).toBeUndefined();
  expect(isSnippetAutoUploadProtected("gitlab", instance, "43")).toBe(true);
});

it("keeps a replacement out of automatic uploads when its saved ID cannot be verified", async () => {
  const record = prepareManualSnippetSync({ ...account, replaceLegacySnippet: true }, () => account);
  api.snippetSyncSettings.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ snippetId: "43" });
  expect(await record({ ...manualResult, snippetId: "43", encryptedSecretsPresent: false, legacyCleanupRequiredId: "42" }, true)).toBe(true);
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
  expect(readSnippetRemoteContentHash("gitlab", instance, "43")).toBeUndefined();
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
});

it("requires a fresh ID only for replacements and preserves ordinary same-ID checks", async () => {
  const migrate = prepareManualSnippetSync({ ...account, replaceLegacySnippet: true }, () => account);
  const upload = prepareManualSnippetSync(account, () => account);
  expect(await migrate(manualResult, true)).toBe(false);
  expect(await upload({ ...manualResult, snippetId: "43" }, true)).toBe(false);
  expect(readSnippetRemoteContentHash(...target)).toBe("v1");
  expect(readSnippetRemoteContentHash("gitlab", instance, "43")).toBeUndefined();
});

it.each(["provider", "instance", "snippet", "saved ID", "baseline"])("does not pause a new target if the %s changes during a manual sync", async (change) => {
  const record = prepareManualSnippetSync(account, () => (change === "snippet" ? { ...account, snippetId: "43" } : account));
  if (change === "provider") {
    localStorage.setItem("dbx-snippet-provider", "github");
    writeSnippetAutoUploadFields("github", undefined, { enabled: true, intervalMinutes: 5 });
  } else if (change === "instance") {
    localStorage.setItem("dbx-gitlab-instance-url", "https://other.example");
    writeSnippetAutoUploadFields("gitlab", "https://other.example", { enabled: true, intervalMinutes: 5 });
  } else if (change === "saved ID") api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
  else if (change === "baseline") writeSnippetRemoteContentHash(...target, "v3");
  expect(await record(manualResult, true)).toBe(false);
  expect(isSnippetAutoUploadProtected("gitlab", instance, "43")).toBe(false);
  expect(readSnippetRemoteContentHash(...target)).toBe(change === "baseline" ? "v3" : "v2");
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it("does not protect a previous version when the manual sync hash could not be saved", async () => {
  rejectStorageWrites((key) => key.includes("-remote-hash-"));
  const record = prepareManualSnippetSync(account, () => account);
  await record(manualResult, true);
  expect(readSnippetRemoteContentHash(...target)).toBe("v1");
  expect(isSnippetAutoUploadProtected(...target)).toBe(false);
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it.each(["switch", "disable"])("records a completed upload for its original snippet even after a %s", async (action) => {
  writeSnippetRemoteContentHash("gitlab", instance, "43", "other");
  api.snippetSyncUpload.mockImplementation(async () => {
    if (action === "switch") api.snippetSyncSettings.mockResolvedValue({ snippetId: "43" });
    else writeSnippetAutoUploadFields("gitlab", instance, { enabled: false, intervalMinutes: 12 });
    return { snippetId: "42", remoteContentHash: "v2" };
  });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(readSnippetRemoteContentHash(...target)).toBe("v2");
  expect(readSnippetRemoteContentHash("gitlab", instance, "43")).toBe("other");
  expect(readSnippetAutoUploadConfig().enabled).toBe(action === "switch");
});

it.each(["protected", "missing"])("verifies the saved ID before pausing for a %s baseline", async (state) => {
  if (state === "protected") markSnippetAutoUploadProtected(...target, "v1");
  else writeSnippetRemoteContentHash(...target, undefined);
  writeSnippetRemoteContentHash("gitlab", instance, "43", "v1");
  api.snippetSyncSettings.mockResolvedValueOnce({ snippetId: "42" }).mockResolvedValue({ snippetId: "43" });
  await useSnippetAutoUpload().runSnippetAutoUpload();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it.each(["create", "plain update", "protected update while disabled"])("does not accept a late %s for a different saved ID", async (kind) => {
  const original = kind === "create" ? { ...account, snippetId: undefined } : account;
  if (kind !== "plain update") writeSnippetAutoUploadFields("gitlab", instance, { enabled: false, intervalMinutes: 5 });
  const record = prepareManualSnippetSync(original, () => original);
  api.snippetSyncSettings.mockResolvedValue({ snippetId: "44" });
  const result = { ...manualResult, snippetId: original.snippetId ?? "43", encryptedSecretsPresent: kind !== "plain update" };
  expect(await record(result, false)).toBe(false);
  // The upload still happened. Keep its own version, but never let its caller
  // assign the ID or export selection to the newly selected snippet.
  expect(readSnippetRemoteContentHash("gitlab", instance, result.snippetId)).toBe("v2");
  expect(readSnippetRemoteContentHash("gitlab", instance, "44")).toBeUndefined();
  expect(readSnippetAutoUploadConfig().enabled).toBe(kind === "plain update");
});

it.each([true, false])("keeps only protected version evidence on a failed manual target recheck (protected=%s)", async (encryptedSecretsPresent) => {
  const record = prepareManualSnippetSync(account, () => account);
  api.snippetSyncSettings.mockRejectedValueOnce(new Error("settings unavailable"));
  expect(await record({ ...manualResult, encryptedSecretsPresent }, false)).toBe(false);
  expect(readSnippetRemoteContentHash(...target)).toBe(encryptedSecretsPresent ? "v2" : "v1");
  expect(isSnippetAutoUploadProtected(...target)).toBe(encryptedSecretsPresent);
  expect(readSnippetAutoUploadConfig().enabled).toBe(true);
});

it("uploads only confirmed data to the pinned snippet while the timer is disabled", async () => {
  writeSnippetAutoUploadFields("gitlab", instance, { enabled: false, intervalMinutes: 5 });
  api.snippetSyncUpload.mockResolvedValueOnce(manualResult);
  const captured = await snippetShortcutTarget();
  const selection = { savedSqlFiles: ["demo"], includeSecrets: false, syncCredentials: false };
  const { uploadSelectedSnippet } = useSnippetAutoUpload();
  expect(await uploadSelectedSnippet(captured!, selection)).toEqual(manualResult);
  expect(api.snippetSyncUpload).toHaveBeenCalledExactlyOnceWith(account, {}, undefined, false, undefined, selection, "v1", true);
  expect(readSnippetAutoUploadConfig().enabled).toBe(false);
  expect(readSnippetRemoteContentHash(...target)).toBe("v2");
});
it("refuses changed targets, changed hashes and credentials after opening the selection", async () => {
  const captured = await snippetShortcutTarget();
  const { uploadSelectedSnippet } = useSnippetAutoUpload();
  const selection = { includeSecrets: false, syncCredentials: false };
  await uploadSelectedSnippet(captured!, { ...selection, includeSecrets: true });
  api.snippetSyncSettings.mockResolvedValueOnce({ snippetId: "different" });
  await uploadSelectedSnippet(captured!, selection);
  writeSnippetRemoteContentHash(...target, "changed");
  await uploadSelectedSnippet(captured!, selection);
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
});
it("requires a remembered token before showing the quick upload", async () => {
  api.snippetTokenStatus.mockResolvedValueOnce({ hasSavedToken: false });
  expect(await snippetShortcutTarget()).toBeUndefined();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
});

it.each(["protected", "token", "credential selection"] as const)("refuses shortcut writes after a late %s change", async (change) => {
  const captured = await snippetShortcutTarget();
  const { uploadSelectedSnippet } = useSnippetAutoUpload();
  if (change === "protected") markSnippetAutoUploadProtected(...target, "v1");
  if (change === "token") api.snippetTokenStatus.mockResolvedValueOnce({ hasSavedToken: false });
  expect(await uploadSelectedSnippet(captured!, { includeSecrets: false, syncCredentials: change === "credential selection" })).toBeUndefined();
  expect(api.snippetSyncUpload).not.toHaveBeenCalled();
  expect(readSnippetRemoteContentHash(...target)).toBe("v1");
});
it("ignores duplicate requests, reports errors and releases the shortcut lock for retry", async () => {
  const captured = await snippetShortcutTarget();
  const { uploadSelectedSnippet } = useSnippetAutoUpload();
  const selection = { includeSecrets: false, syncCredentials: false };
  api.snippetSyncUpload.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(manualResult);
  const first = uploadSelectedSnippet(captured!, selection);
  expect(await uploadSelectedSnippet(captured!, selection)).toBeUndefined();
  await expect(first).rejects.toThrow("offline");
  expect(readSnippetRemoteContentHash(...target)).toBe("v1");
  expect(await uploadSelectedSnippet(captured!, selection)).toEqual(manualResult);
  expect(api.snippetSyncUpload).toHaveBeenCalledTimes(2);
});
