export type AppCloseAction = "quit" | "hide" | "window";

export interface DraftPersistFailure {
  action: AppCloseAction;
  message: string;
}

export interface AppCloseState {
  pendingAppCloseAction: AppCloseAction | null;
  isQuitPrepared: boolean;
  draftPersistFailure: DraftPersistFailure | null;
}

export interface AppClosePersistenceOptions {
  persist: () => Promise<void>;
  settleWorkspaces?: (isCurrent: () => boolean) => Promise<boolean>;
  canClose?: () => boolean;
  beforeQuit: () => Promise<void>;
  close: (action: AppCloseAction) => Promise<void>;
  cancelQuit: () => void;
  onReset: () => void;
  onCloseError: (error: unknown) => void;
}

export function createAppClosePersistence(state: AppCloseState, options: AppClosePersistenceOptions) {
  // Another window can cancel a quit and start a new one while an await is pending.
  // Never let the old attempt complete (or cancel) the new request.
  let active: { action: AppCloseAction } | null = null;

  function reset() {
    active = null;
    state.pendingAppCloseAction = null;
    state.isQuitPrepared = false;
    state.draftPersistFailure = null;
    options.onReset();
  }

  function cancel() {
    if (state.pendingAppCloseAction === "quit" || state.isQuitPrepared) options.cancelQuit();
    reset();
  }

  async function complete(attempt: { action: AppCloseAction }) {
    try {
      const closing = attempt.action !== "hide";
      if (attempt.action === "quit") state.isQuitPrepared = true;
      // Discarding a failed draft save does not release live workspaces.
      if (closing && options.settleWorkspaces) {
        const settled = await options.settleWorkspaces(() => active === attempt);
        if (active !== attempt) return;
        if (!settled) return cancel();
      }
      if (attempt.action === "quit") {
        await options.beforeQuit();
        if (active !== attempt) return;
      }
      // A workspace may have opened while cleanup was in flight.
      if (closing && options.canClose?.() === false) return cancel();
      await options.close(attempt.action);
      if (active !== attempt) return;
      // A successful quit stays prepared while other windows approve it.
      active = null;
      state.pendingAppCloseAction = null;
    } catch (error) {
      if (active !== attempt) return;
      cancel();
      options.onCloseError(error);
    }
  }

  async function finish(action: AppCloseAction) {
    if (active || state.isQuitPrepared) return;
    const attempt = { action };
    active = attempt;
    state.pendingAppCloseAction = action;
    state.isQuitPrepared = action === "quit";
    try {
      await options.persist();
    } catch (error) {
      if (active !== attempt) return;
      // Release the inert app shell for the dialog, but keep the native quit request alive.
      state.isQuitPrepared = false;
      state.draftPersistFailure = { action, message: error instanceof Error ? error.message : String(error) };
      return;
    }
    if (active === attempt) await complete(attempt);
  }

  async function discard() {
    if (!active || !state.draftPersistFailure) return;
    state.draftPersistFailure = null;
    await complete(active);
  }

  return { finish, discard, cancel, reset };
}
