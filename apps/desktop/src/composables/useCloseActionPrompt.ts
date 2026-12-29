import { reactive, ref, toRefs } from "vue";
import { createAppClosePersistence, type AppCloseAction, type AppClosePersistenceOptions, type AppCloseState } from "@/lib/app/appClosePersistence";
import type { DisconnectConnectionsBeforeQuitOptions } from "@/lib/app/appQuitCleanup";
import { useSettingsStore } from "@/stores/settingsStore";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import * as api from "@/lib/backend/api";
import { invoke } from "@tauri-apps/api/core";

export type { AppCloseAction };
type AppCloseRequestTarget = "settings" | "quit" | "window";

export interface AppCloseRequestOptions {
  requireCloseActionChoice?: boolean;
}

type AppCloseRequestEventPayload = AppCloseRequestTarget | { target?: AppCloseRequestTarget; windowLabel?: string; quitRequestId?: string };

interface AppCloseRequestPayload {
  payload?: AppCloseRequestEventPayload;
}

function parseCloseRequestPayload(payload: AppCloseRequestEventPayload | undefined): { target: AppCloseRequestTarget; windowLabel?: string; quitRequestId?: string } {
  if (typeof payload === "object" && payload) {
    const target = payload.target === "quit" || payload.target === "window" ? payload.target : "settings";
    return { target, windowLabel: typeof payload.windowLabel === "string" ? payload.windowLabel : undefined, quitRequestId: payload.quitRequestId };
  }
  return { target: payload === "quit" || payload === "window" ? payload : "settings" };
}

interface CloseActionPromptOptions extends Omit<AppClosePersistenceOptions, "close" | "cancelQuit"> {
  quitConnections?: () => DisconnectConnectionsBeforeQuitOptions;
  requestClose: (action: AppCloseAction, requestOptions?: AppCloseRequestOptions) => void;
  onQuitCancelled: () => void;
}

export function useCloseActionPrompt(options: CloseActionPromptOptions) {
  const settingsStore = useSettingsStore();
  const showCloseActionPrompt = ref(false);
  const state = reactive<AppCloseState>({ pendingAppCloseAction: null, isQuitPrepared: false, draftPersistFailure: null });
  const persistence = createAppClosePersistence(state, { ...options, close: performCloseAction, cancelQuit: cancelAppQuit });
  let quitRequestId: string | undefined;
  const unlistenHandles: Array<() => void> = [];

  function actionForRequest(target: AppCloseRequestTarget): AppCloseAction {
    if (target === "quit") return "quit";
    return settingsStore.desktopSettings.quit_on_close ? "quit" : "hide";
  }

  async function performCloseAction(action: AppCloseAction) {
    if (!isTauriRuntime()) return;
    if (action === "window") {
      await api.completeWindowClose();
      return;
    }
    if (action === "quit" && options.quitConnections) {
      await api.completeAppClose(action, quitRequestId, options.quitConnections());
    } else {
      await api.completeAppClose(action, action === "quit" ? quitRequestId : undefined);
    }
  }

  function cancelAppQuit() {
    state.isQuitPrepared = false;
    void invoke("cancel_app_quit", { quitRequestId }).catch(() => {});
    quitRequestId = undefined;
  }

  function handleCloseRequest(target: AppCloseRequestTarget = "settings") {
    if (target === "window") {
      options.requestClose("window");
      return;
    }
    const action = actionForRequest(target);
    options.requestClose(action, {
      requireCloseActionChoice: target === "settings" && !settingsStore.desktopSettings.close_action_prompted,
    });
  }

  async function applyCloseChoice(action: AppCloseAction) {
    showCloseActionPrompt.value = false;
    await settingsStore.updateDesktopSettings({
      quit_on_close: action === "quit",
      close_action_prompted: true,
    });
    options.requestClose(action, { requireCloseActionChoice: false });
  }

  function chooseQuit() {
    void applyCloseChoice("quit");
  }

  function chooseMinimize() {
    void applyCloseChoice("hide");
  }

  function cancelCloseActionPrompt() {
    showCloseActionPrompt.value = false;
  }

  function setupCloseActionPromptListener() {
    if (!isTauriRuntime()) return;
    void import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) => {
      // 模块级 `listen` 默认订阅 `Any`，会让每个 WebView 都收到子窗口关闭事件。
      // 同时校验事件携带的目标窗口标签，以兼容某些运行时把事件广播给所有 WebView 的情况。
      const currentWindow = getCurrentWebviewWindow();
      currentWindow
        .listen<AppCloseRequestEventPayload>("dbx-app-close-requested", (event: AppCloseRequestPayload) => {
          const request = parseCloseRequestPayload(event.payload);
          if (request.windowLabel && request.windowLabel !== currentWindow.label) return;
          if (request.target === "quit" && request.quitRequestId) {
            quitRequestId = request.quitRequestId;
            // A pending window close or hide cannot approve Quit. Release the native
            // request before its target window can disappear, keeping the local decision.
            if (state.pendingAppCloseAction === "window" || state.pendingAppCloseAction === "hide") {
              cancelAppQuit();
              return;
            }
          }
          handleCloseRequest(request.target);
        })
        .then((unlisten) => {
          unlistenHandles.push(unlisten);
          return import("@tauri-apps/api/event").then(({ listen }) =>
            listen("dbx-app-quit-cancelled", () => {
              quitRequestId = undefined;
              if (state.pendingAppCloseAction === "quit") options.onQuitCancelled();
              if (state.pendingAppCloseAction === "quit" || state.isQuitPrepared) persistence.reset();
            }),
          );
        })
        .then((unlisten) => {
          unlistenHandles.push(unlisten);
          // Rust falls back to native Quit until this listener is installed, so a
          // failed WebView2 startup cannot leave the tray request waiting forever.
          void invoke("mark_frontend_ready");
        });
    });
  }

  function cleanupCloseActionPromptListener() {
    unlistenHandles.forEach((unlisten) => unlisten());
    unlistenHandles.length = 0;
  }

  return {
    showCloseActionPrompt,
    ...toRefs(state),
    finishCloseWithRequiredPersist: persistence.finish,
    discardDraftsAndClose: persistence.discard,
    cancelPendingAppClose: persistence.cancel,
    cancelAppQuit,
    chooseQuit,
    chooseMinimize,
    cancelCloseActionPrompt,
    performCloseAction,
    setupCloseActionPromptListener,
    cleanupCloseActionPromptListener,
  };
}
