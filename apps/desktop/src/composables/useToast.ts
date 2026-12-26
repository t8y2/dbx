import { ref, type Ref } from "vue";

export type ToastAction = { label: string; onClick: () => void };
export type ToastOptions = { persistent: true; loading?: boolean };
export type PersistentToast = { id: number; message: string; action?: ToastAction; loading?: boolean };

type ToastState = {
  message: Ref<string>;
  visible: Ref<boolean>;
  timer: number;
  action: Ref<ToastAction | undefined>;
  persistentMessages: Ref<PersistentToast[]>;
  nextId: number;
};

declare global {
  var __DBX_TOAST_STATE__: ToastState | undefined;
  var __DBX_CONNECTING_TOAST_IDS__: Map<string, number> | undefined;
}

const toastState =
  globalThis.__DBX_TOAST_STATE__ ??
  (globalThis.__DBX_TOAST_STATE__ = {
    message: ref(""),
    visible: ref(false),
    timer: 0,
    action: ref<ToastAction | undefined>(undefined),
    persistentMessages: ref<PersistentToast[]>([]),
    nextId: 1,
  });

// The global state can predate these fields when the module is hot-reloaded.
toastState.persistentMessages ??= ref<PersistentToast[]>([]);
toastState.nextId ??= 1;

// "正在连接" toasts are tracked by connection name at module level so they can be
// dismissed from anywhere. A connection dialog closes (and unmounts) the moment it
// saves, so Vue drops its emitted "connectSettled"; the toast must not depend on
// that component being alive. Keep the index global so hot reload does not leak it.
const connectingToastIds = globalThis.__DBX_CONNECTING_TOAST_IDS__ ?? (globalThis.__DBX_CONNECTING_TOAST_IDS__ = new Map<string, number>());
const CONNECTING_TOAST_TIMEOUT_MS = 30000;

/** Show a persistent loading toast for an in-flight connection, keyed by name. */
export function showConnectingToast(name: string, message: string) {
  dismissConnectingToast(name);
  const { toast } = useToast();
  const id = toast(message, { persistent: true, loading: true });
  if (id === undefined) return;
  connectingToastIds.set(name, id);
  // Fallback only: normal completion dismisses immediately via dismissConnectingToast.
  window.setTimeout(() => {
    if (connectingToastIds.get(name) !== id) return;
    useToast().dismissToast(id);
    connectingToastIds.delete(name);
  }, CONNECTING_TOAST_TIMEOUT_MS);
}

/** Dismiss the "正在连接" toast for a connection as soon as it settles. */
export function dismissConnectingToast(name: string) {
  const id = connectingToastIds.get(name);
  if (id === undefined) return;
  useToast().dismissToast(id);
  connectingToastIds.delete(name);
}

export function useToast() {
  function toast(msg: string, duration: number | ToastOptions = 2000, action?: ToastAction) {
    if (typeof duration === "object" && duration.persistent) {
      const id = toastState.nextId++;
      toastState.persistentMessages.value.push({ id, message: msg, action, loading: duration.loading });
      return id;
    }
    toastState.message.value = msg;
    toastState.action.value = action;
    toastState.visible.value = true;
    clearTimeout(toastState.timer);
    toastState.timer = window.setTimeout(
      () => {
        toastState.visible.value = false;
        toastState.action.value = undefined;
      },
      typeof duration === "number" ? duration : 2000,
    );
  }

  function dismissToast(id?: number) {
    if (id !== undefined) {
      toastState.persistentMessages.value = toastState.persistentMessages.value.filter((entry) => entry.id !== id);
      return;
    }
    clearTimeout(toastState.timer);
    toastState.visible.value = false;
    toastState.action.value = undefined;
  }

  return { message: toastState.message, visible: toastState.visible, action: toastState.action, persistentMessages: toastState.persistentMessages, toast, dismissToast };
}
