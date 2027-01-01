<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Minus, Square, Copy, X } from "@lucide/vue";
import { getPlatform } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { DEFAULT_WINDOW_BUTTON_LAYOUT, type WindowButton } from "@/lib/app/windowButtonLayout";
import { useSettingsStore, type WindowControlsStyle } from "@/stores/settingsStore";

interface LinuxWindowControlIcons {
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
}

const props = withDefaults(
  defineProps<{
    isMaximized: boolean;
    controlsStyle?: WindowControlsStyle;
    /** Buttons to draw, in order. */
    buttons?: WindowButton[];
  }>(),
  { buttons: () => DEFAULT_WINDOW_BUTTON_LAYOUT.right },
);

const emit = defineEmits<{
  minimize: [];
  "toggle-maximize": [];
  close: [];
}>();

const { t } = useI18n();
const settingsStore = useSettingsStore();

// GNOME headerbars use round, symbolic Adwaita-style buttons rather than the
// full-height rectangular Windows buttons.
const isLinux = getPlatform() === "linux";
const resolvedControlsStyle = computed<WindowControlsStyle>(() => props.controlsStyle ?? settingsStore.editorSettings.windowControlsStyle);
const useTrafficLights = computed(() => resolvedControlsStyle.value === "traffic-lights");

// Glyphs from the active GTK icon theme, used as CSS masks so they take the text
// colour and cannot run script. Null until loaded or when the theme lacks them,
// in which case the bundled inline icons below are used.
const themeIcons = ref<Record<keyof LinuxWindowControlIcons, string> | null>(null);
const maximizeMask = computed(() => (props.isMaximized ? themeIcons.value?.restore : themeIcons.value?.maximize));

function svgMask(svg: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

onMounted(async () => {
  if (!isLinux || !isTauriRuntime()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const icons = await invoke<LinuxWindowControlIcons | null>("get_linux_window_control_icons");
    if (icons) {
      themeIcons.value = { minimize: svgMask(icons.minimize), maximize: svgMask(icons.maximize), restore: svgMask(icons.restore), close: svgMask(icons.close) };
    }
  } catch {
    // keep the bundled icons
  }
});
</script>

<template>
  <div v-if="useTrafficLights" data-window-controls-style="traffic-lights" class="dbx-traffic-light-controls flex items-center gap-2 ml-2 mr-1.5">
    <template v-for="button in buttons" :key="button">
      <button v-if="button === 'minimize'" type="button" class="dbx-traffic-light-button dbx-traffic-light-minimize" :title="t('tabs.minimizeWindow')" :aria-label="t('tabs.minimizeWindow')" @click="emit('minimize')">
        <svg viewBox="0 0 12 12" class="dbx-traffic-light-glyph" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
          <path d="M2.75 6h6.5" />
        </svg>
      </button>
      <button v-else-if="button === 'maximize'" type="button" class="dbx-traffic-light-button dbx-traffic-light-maximize" :title="t('tabs.maximizeWindow')" :aria-label="t('tabs.maximizeWindow')" @click="emit('toggle-maximize')">
        <svg v-if="isMaximized" viewBox="0 0 12 12" class="dbx-traffic-light-glyph" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5.5 3.5v2h-2M6.5 8.5v-2h2" />
        </svg>
        <svg v-else viewBox="0 0 12 12" class="dbx-traffic-light-glyph" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3.5 6.5v-3h3M8.5 5.5v3h-3" />
        </svg>
      </button>
      <button v-else-if="button === 'close'" type="button" class="dbx-traffic-light-button dbx-traffic-light-close" :title="t('tabs.closeWindow')" :aria-label="t('tabs.closeWindow')" @click="emit('close')">
        <svg viewBox="0 0 12 12" class="dbx-traffic-light-glyph" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
          <path d="m3.25 3.25 5.5 5.5m0-5.5-5.5 5.5" />
        </svg>
      </button>
    </template>
  </div>
  <div v-else-if="isLinux" data-window-controls-style="native" class="flex items-center gap-[13px] ml-1 mr-1">
    <template v-for="button in buttons" :key="button">
      <button v-if="button === 'minimize'" type="button" class="dbx-gnome-window-button" :title="t('tabs.minimizeWindow')" :aria-label="t('tabs.minimizeWindow')" @click="emit('minimize')">
        <span v-if="themeIcons" class="dbx-gnome-window-glyph" :style="{ maskImage: themeIcons.minimize, WebkitMaskImage: themeIcons.minimize }" />
        <svg v-else viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 11.5h8" /></svg>
      </button>
      <button v-else-if="button === 'maximize'" type="button" class="dbx-gnome-window-button" :title="t('tabs.maximizeWindow')" :aria-label="t('tabs.maximizeWindow')" @click="emit('toggle-maximize')">
        <span v-if="themeIcons" class="dbx-gnome-window-glyph" :style="{ maskImage: maximizeMask, WebkitMaskImage: maximizeMask }" />
        <svg v-else-if="isMaximized" viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">
          <path d="M5.5 5.5V4.25a.75.75 0 0 1 .75-.75h5.5a.75.75 0 0 1 .75.75v5.5a.75.75 0 0 1-.75.75H10.5" />
          <rect x="3.5" y="5.5" width="7" height="7" rx=".75" />
        </svg>
        <svg v-else viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><rect x="3.5" y="3.5" width="9" height="9" rx="1" /></svg>
      </button>
      <button v-else-if="button === 'close'" type="button" class="dbx-gnome-window-button" :title="t('tabs.closeWindow')" :aria-label="t('tabs.closeWindow')" @click="emit('close')">
        <span v-if="themeIcons" class="dbx-gnome-window-glyph" :style="{ maskImage: themeIcons.close, WebkitMaskImage: themeIcons.close }" />
        <svg v-else viewBox="0 0 16 16" class="size-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg>
      </button>
    </template>
  </div>
  <div v-else data-window-controls-style="native" class="flex items-stretch -mr-2 ml-1">
    <template v-for="button in buttons" :key="button">
      <button v-if="button === 'minimize'" type="button" class="inline-flex items-center justify-center w-11.5 h-10 hover:bg-foreground/10 transition-colors" :title="t('tabs.minimizeWindow')" :aria-label="t('tabs.minimizeWindow')" @click="emit('minimize')">
        <Minus class="h-4 w-4" />
      </button>
      <button v-else-if="button === 'maximize'" type="button" class="inline-flex items-center justify-center w-11.5 h-10 hover:bg-foreground/10 transition-colors" :title="t('tabs.maximizeWindow')" :aria-label="t('tabs.maximizeWindow')" @click="emit('toggle-maximize')">
        <Copy v-if="isMaximized" class="h-3.5 w-3.5" />
        <Square v-else class="h-3.5 w-3.5" />
      </button>
      <button v-else-if="button === 'close'" type="button" class="inline-flex items-center justify-center w-11.5 h-10 hover:bg-red-500 hover:text-white transition-colors" :title="t('tabs.closeWindow')" :aria-label="t('tabs.closeWindow')" @click="emit('close')">
        <X class="h-4 w-4" />
      </button>
    </template>
  </div>
</template>

<style scoped>
.dbx-traffic-light-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: 9999px;
  border: 1px solid transparent;
  transition:
    filter 0.12s ease,
    transform 0.12s ease;
}

.dbx-traffic-light-minimize {
  background-color: #febc2e;
  border-color: #dfa023;
  color: rgba(110, 69, 0, 0.85);
}

.dbx-traffic-light-maximize {
  background-color: #28c840;
  border-color: #1aab29;
  color: rgba(0, 77, 13, 0.85);
}

.dbx-traffic-light-close {
  background-color: #ff5f57;
  border-color: #e0443e;
  color: rgba(110, 14, 10, 0.85);
}

.dbx-traffic-light-glyph {
  width: 9px;
  height: 9px;
  opacity: 0;
  transition: opacity 0.12s ease;
}

.dbx-traffic-light-controls:hover .dbx-traffic-light-glyph,
.dbx-traffic-light-controls:focus-within .dbx-traffic-light-glyph {
  opacity: 1;
}

.dbx-traffic-light-button:active {
  filter: brightness(0.9);
  transform: scale(0.94);
}

.dbx-gnome-window-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 9999px;
  color: var(--foreground);
  background: color-mix(in srgb, var(--foreground) 8%, transparent);
  transition: background-color 0.12s;
}

.dbx-gnome-window-glyph {
  display: block;
  width: 16px;
  height: 16px;
  background-color: currentColor;
  mask-repeat: no-repeat;
  mask-position: center;
  mask-size: contain;
  -webkit-mask-repeat: no-repeat;
  -webkit-mask-position: center;
  -webkit-mask-size: contain;
}

.dbx-gnome-window-button:hover {
  background: color-mix(in srgb, var(--foreground) 16%, transparent);
}

.dbx-gnome-window-button:active {
  background: color-mix(in srgb, var(--foreground) 24%, transparent);
}
</style>
