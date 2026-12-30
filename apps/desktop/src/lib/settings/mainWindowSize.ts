import { watch } from "vue";

// Keep the configured lower bound and startup recovery intact by default.
// Serialize native writes so rapid preference changes cannot leave a stale
// lower bound on a tiling window manager.
export function followWindowLimit(enabled: () => boolean, setMinimum: (size: [number, number] | null) => Promise<void>) {
  let pending = Promise.resolve();
  return watch(
    enabled,
    (unlocked, previous) => {
      if (!unlocked && previous === undefined) return;
      pending = pending.then(() => setMinimum(unlocked ? null : [760, 600])).catch((error) => console.error("Unable to update the main window minimum size", error));
    },
    { immediate: true },
  );
}
