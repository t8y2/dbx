import { ref } from "vue";

// Each Tauri window has its own JS context. The main window publishes the
// effective decoration state only once the window manager accepts the change.
export const nativeLinuxTitleBar = ref(false);

export function createDecorationQueue(apply: (enabled: boolean) => Promise<boolean>, reportError: (error: unknown) => void) {
  let pending = Promise.resolve();
  return (enabled: boolean) => {
    pending = pending.then(async () => {
      try {
        nativeLinuxTitleBar.value = await apply(enabled);
      } catch (error) {
        reportError(error);
      }
    });
    return pending;
  };
}
