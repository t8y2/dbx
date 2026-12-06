import { computed, readonly, ref, watch } from "vue";
import { persistAppAppearancePatch, readUiAnimationsPreference, UI_ANIMATIONS_STORAGE_KEY, UI_ANIMATIONS_WRITE_KEY } from "@/lib/app/appAppearance";

const enabled = ref(false);
const systemReducesMotion = ref(false);

export const uiAnimationsEnabled = readonly(enabled);
export const uiMotionEnabled = computed(() => enabled.value && !systemReducesMotion.value);
export const uiScrollBehavior = computed<ScrollBehavior>(() => (uiMotionEnabled.value ? "smooth" : "instant"));

export function setUiAnimationsEnabled(value: boolean) {
  if (enabled.value === value) return;
  enabled.value = value;
  persistAppAppearancePatch({ uiAnimationsEnabled: value });
}

export function initializeAppMotion() {
  const readPreference = () => {
    enabled.value = readUiAnimationsPreference() === true;
  };
  readPreference();
  window.addEventListener("storage", (event) => {
    if (event.key === UI_ANIMATIONS_STORAGE_KEY || event.key === UI_ANIMATIONS_WRITE_KEY || event.key === null) readPreference();
  });

  const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  systemReducesMotion.value = media?.matches ?? false;
  media?.addEventListener?.("change", (event) => {
    systemReducesMotion.value = event.matches;
  });
  watch(uiMotionEnabled, (active) => document.documentElement.toggleAttribute("data-dbx-ui-motion", active), { immediate: true, flush: "sync" });
}
