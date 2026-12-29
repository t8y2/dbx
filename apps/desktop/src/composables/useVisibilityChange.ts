import { onMounted, onUnmounted } from "vue";
import { refreshConnections } from "@/lib/backend/api";

let hiddenAt: number | null = null;

function handleVisibilityChange() {
  if (document.hidden) {
    hiddenAt = Date.now();
  } else {
    const wasHidden = hiddenAt;
    hiddenAt = null;
    if (wasHidden && Date.now() - wasHidden > 30_000) {
      // An active query can outlive the background pause. Let its request settle independently.
      refreshConnections().catch(() => {});
    }
  }
}

export function useVisibilityChange() {
  onMounted(() => {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  });

  onUnmounted(() => {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  });
}
