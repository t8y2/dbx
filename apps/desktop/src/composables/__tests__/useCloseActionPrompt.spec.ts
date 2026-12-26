// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DraftPersistFailureDialog from "@/components/layout/DraftPersistFailureDialog.vue";
import en from "@/i18n/locales/en";
import { useCloseActionPrompt } from "../useCloseActionPrompt";

const native = vi.hoisted(() => {
  const listeners = new Map<string, (event: { payload?: unknown }) => void>();
  return {
    listeners,
    listen: async (event: string, listener: (event: { payload?: unknown }) => void) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    invoke: vi.fn().mockResolvedValue(undefined),
    completeAppClose: vi.fn().mockResolvedValue(undefined),
    completeWindowClose: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ desktopSettings: { quit_on_close: false, close_action_prompted: true } }) }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => native);
vi.mock("@tauri-apps/api/core", () => native);
vi.mock("@tauri-apps/api/event", () => native);
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main", listen: native.listen }) }));

const message = "database disk image is malformed";
const persist = vi.fn<() => Promise<void>>();
const beforeQuit = vi.fn<() => Promise<void>>();
const settleWorkspaces = vi.fn<(isCurrent: () => boolean) => Promise<boolean>>();
const canClose = vi.fn<() => boolean>();
const onCloseError = vi.fn();
let flow: ReturnType<typeof useCloseActionPrompt>;
let app: ReturnType<typeof createApp>;
let pending: Promise<void>;

function request(target: "quit" | "window" | "settings", quitRequestId?: string) {
  native.listeners.get("dbx-app-close-requested")!({ payload: { target, quitRequestId, windowLabel: "main" } });
  return pending;
}

function externalCancel() {
  native.listeners.get("dbx-app-quit-cancelled")!({});
}

function click(label: string) {
  const button = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);
  expect(button).toBeDefined();
  button!.click();
  return pending;
}

beforeEach(async () => {
  vi.clearAllMocks();
  persist.mockResolvedValue(undefined);
  beforeQuit.mockResolvedValue(undefined);
  settleWorkspaces.mockResolvedValue(true);
  canClose.mockReturnValue(true);
  flow = useCloseActionPrompt({
    requestClose: (action) => {
      pending = flow.finishCloseWithRequiredPersist(action);
    },
    persist,
    settleWorkspaces,
    canClose,
    beforeQuit,
    onQuitCancelled: vi.fn(),
    onReset: vi.fn(),
    onCloseError,
  });
  flow.setupCloseActionPromptListener();
  await vi.dynamicImportSettled();
  app = createApp({
    render() {
      const failure = flow.draftPersistFailure.value;
      return failure && h(DraftPersistFailureDialog, { failure, onCancel: flow.cancelPendingAppClose, onDiscard: () => (pending = flow.discardDraftsAndClose()) });
    },
  });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
});

afterEach(() => {
  flow.cleanupCloseActionPromptListener();
  app.unmount();
});

describe("draft persistence during close", () => {
  it.each([
    ["quit", en.settings.appCloseDiscardDraftsQuit],
    ["window", en.settings.appCloseDiscardDraftsWindow],
  ] as const)("does not bypass a busy routine when discarding drafts on %s", async (target, label) => {
    persist.mockRejectedValueOnce(message);
    settleWorkspaces.mockResolvedValueOnce(false);
    await request(target, "first");
    expect(settleWorkspaces).not.toHaveBeenCalled();
    await click(label);
    expect(settleWorkspaces).toHaveBeenCalledTimes(1);
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(native.completeAppClose).not.toHaveBeenCalled();
    expect(native.completeWindowClose).not.toHaveBeenCalled();
    expect(flow.pendingAppCloseAction.value).toBeNull();
    expect(flow.isQuitPrepared.value).toBe(false);
    if (target === "quit") expect(native.invoke).toHaveBeenCalledWith("cancel_app_quit", { quitRequestId: "first" });
    await request(target, "second");
    if (target === "quit") expect(native.completeAppClose).toHaveBeenCalledWith("quit", "second");
    else expect(native.completeWindowClose).toHaveBeenCalledOnce();
  });

  it("does not settle workspaces or block hiding to the tray", async () => {
    canClose.mockReturnValue(false);
    await request("settings");
    expect(settleWorkspaces).not.toHaveBeenCalled();
    expect(canClose).not.toHaveBeenCalled();
    expect(native.completeAppClose).toHaveBeenCalledWith("hide", undefined);
  });

  it("checks for newly opened routines after quit cleanup", async () => {
    beforeQuit.mockImplementationOnce(async () => {
      canClose.mockReturnValue(false);
    });
    await request("quit", "first");
    expect(persist).toHaveBeenCalledBefore(settleWorkspaces);
    expect(settleWorkspaces).toHaveBeenCalledBefore(beforeQuit);
    expect(beforeQuit).toHaveBeenCalledBefore(canClose);
    expect(native.completeAppClose).not.toHaveBeenCalled();
    expect(native.invoke).toHaveBeenCalledWith("cancel_app_quit", { quitRequestId: "first" });
  });

  it("ignores an old routine veto after another window cancels quit and starts a new attempt", async () => {
    const deferred = Promise.withResolvers<boolean>();
    settleWorkspaces.mockReturnValueOnce(deferred.promise);
    const first = request("quit", "first");
    await vi.waitFor(() => expect(settleWorkspaces).toHaveBeenCalled());
    const [isCurrent] = settleWorkspaces.mock.calls[0];
    expect(isCurrent()).toBe(true);
    externalCancel();
    persist.mockRejectedValueOnce(message);
    await request("quit", "second");
    expect(isCurrent()).toBe(false);
    deferred.resolve(false);
    await first;
    expect(flow.draftPersistFailure.value?.message).toBe(message);
    expect(native.invoke).not.toHaveBeenCalledWith("cancel_app_quit", expect.anything());
    await flow.discardDraftsAndClose();
    expect(native.completeAppClose).toHaveBeenCalledExactlyOnceWith("quit", "second");
  });

  it("persists before cleanup and keeps a successful quit prepared for other windows", async () => {
    await request("quit", "first");
    expect(persist).toHaveBeenCalledBefore(beforeQuit);
    expect(beforeQuit).toHaveBeenCalledBefore(native.completeAppClose);
    expect(native.completeAppClose).toHaveBeenCalledWith("quit", "first");
    expect(flow.isQuitPrepared.value).toBe(true);
    expect(flow.draftPersistFailure.value).toBeNull();
    externalCancel();
    expect(flow.isQuitPrepared.value).toBe(false);
  });

  it.each([en.common.cancel, "Close"])("shows the real error without cancelling, then %s cancels the original request and allows retry", async (label) => {
    persist.mockRejectedValueOnce(new Error(message));
    await request("quit", "first");
    expect(document.body.textContent).toContain(message);
    expect(flow.pendingAppCloseAction.value).toBe("quit");
    expect(flow.isQuitPrepared.value).toBe(false);
    expect(native.invoke).not.toHaveBeenCalledWith("cancel_app_quit", expect.anything());
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(native.completeAppClose).not.toHaveBeenCalled();

    await click(label);
    expect(native.invoke).toHaveBeenCalledWith("cancel_app_quit", { quitRequestId: "first" });
    expect(flow.pendingAppCloseAction.value).toBeNull();
    expect(flow.draftPersistFailure.value).toBeNull();
    await request("quit", "second");
    expect(native.completeAppClose).toHaveBeenCalledWith("quit", "second");
  });

  it("discards once, prepares quit again and uses the original request ID without retrying persistence", async () => {
    persist.mockRejectedValueOnce(message);
    await request("quit", "first");
    expect(document.body.textContent).toContain(message);
    await request("quit", "first");
    await request("quit");
    const closing = click(en.settings.appCloseDiscardDraftsQuit);
    expect(flow.isQuitPrepared.value).toBe(true);
    await flow.discardDraftsAndClose();
    await closing;
    expect(persist).toHaveBeenCalledTimes(1);
    expect(beforeQuit).toHaveBeenCalledTimes(1);
    expect(beforeQuit).toHaveBeenCalledBefore(native.completeAppClose);
    expect(native.completeAppClose).toHaveBeenCalledExactlyOnceWith("quit", "first");
    expect(native.invoke).not.toHaveBeenCalledWith("cancel_app_quit", expect.anything());
  });

  it("dismisses the dialog on external cancellation and ignores stale discard", async () => {
    persist.mockRejectedValueOnce(message);
    await request("quit", "first");
    externalCancel();
    await nextTick();
    expect(document.body.textContent).not.toContain(message);
    expect(flow.pendingAppCloseAction.value).toBeNull();
    await flow.discardDraftsAndClose();
    expect(native.completeAppClose).not.toHaveBeenCalled();
    await request("quit", "second");
    expect(native.completeAppClose).toHaveBeenCalledExactlyOnceWith("quit", "second");
  });

  it.each(["persist", "cleanup", "close"] as const)("does not let a cancelled %s affect a newer quit", async (step) => {
    const deferred = Promise.withResolvers<void>();
    const boundary = { persist, cleanup: beforeQuit, close: native.completeAppClose }[step];
    boundary.mockReturnValueOnce(deferred.promise);
    const first = request("quit", "first");
    await vi.waitFor(() => expect(boundary).toHaveBeenCalled());
    externalCancel();
    persist.mockRejectedValueOnce(message);
    await request("quit", "second");
    if (step === "cleanup") deferred.resolve();
    else deferred.reject(new Error("cancelled"));
    await first;
    expect(onCloseError).not.toHaveBeenCalled();
    expect(flow.draftPersistFailure.value?.message).toBe(message);
    expect(native.completeAppClose).toHaveBeenCalledTimes(step === "close" ? 1 : 0);
    await flow.discardDraftsAndClose();
    expect(native.completeAppClose).toHaveBeenLastCalledWith("quit", "second");
  });

  it("reports a failed native close after discard, cancels once and permits a fresh attempt", async () => {
    const error = new Error("close failed");
    native.completeAppClose.mockRejectedValueOnce(error);
    persist.mockRejectedValueOnce(message);
    await request("quit", "first");
    await flow.discardDraftsAndClose();
    expect(onCloseError).toHaveBeenCalledExactlyOnceWith(error);
    expect(native.invoke.mock.calls.filter(([command]) => command === "cancel_app_quit")).toEqual([["cancel_app_quit", { quitRequestId: "first" }]]);
    expect(flow.pendingAppCloseAction.value).toBeNull();
    expect(flow.isQuitPrepared.value).toBe(false);
    expect(flow.draftPersistFailure.value).toBeNull();
    await request("quit", "second");
    expect(native.completeAppClose).toHaveBeenLastCalledWith("quit", "second");
  });

  it.each([
    ["window", en.settings.appCloseDiscardDraftsWindow],
    ["settings", en.settings.appCloseHideWithoutSaving],
  ] as const)("rejects a native quit before completing the pending %s decision", async (target, label) => {
    persist.mockRejectedValueOnce(new Error(message));
    await request(target);
    expect(document.body.textContent).toContain(message);
    native.invoke.mockClear();
    native.invoke.mockImplementationOnce(async () => externalCancel());
    await request("quit", "blocked");
    await click(label);

    expect(persist).toHaveBeenCalledTimes(1);
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith("cancel_app_quit", { quitRequestId: "blocked" });
    if (target === "window") {
      expect(native.invoke).toHaveBeenCalledBefore(native.completeWindowClose);
      expect(native.completeWindowClose).toHaveBeenCalledTimes(1);
      expect(native.completeAppClose).not.toHaveBeenCalled();
    } else {
      expect(native.completeAppClose).toHaveBeenCalledExactlyOnceWith("hide", undefined);
      await request("quit", "retry");
      expect(native.completeAppClose).toHaveBeenLastCalledWith("quit", "retry");
    }
  });

  it.each([
    ["window", en.settings.appCloseDiscardDraftsWindow],
    ["settings", en.settings.appCloseHideWithoutSaving],
  ] as const)("preserves the %s action without preparing or cancelling quit", async (target, label) => {
    persist.mockRejectedValueOnce(message).mockRejectedValueOnce(message);
    await request(target);
    await click(en.common.cancel);
    await request(target);
    await click(label);
    if (target === "window") expect(native.completeWindowClose).toHaveBeenCalledTimes(1);
    else expect(native.completeAppClose).toHaveBeenCalledExactlyOnceWith("hide", undefined);
    expect(native.invoke).not.toHaveBeenCalledWith("cancel_app_quit", expect.anything());
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(flow.isQuitPrepared.value).toBe(false);
    expect(flow.pendingAppCloseAction.value).toBeNull();
  });
});
