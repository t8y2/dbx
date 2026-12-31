<script setup lang="ts">
import { computed } from "vue";
import { X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { useSettingsStore } from "@/stores/settingsStore";

const props = defineProps<{ active: boolean; compact?: boolean; label: string }>();
const emit = defineEmits<{ close: [] }>();
const settings = useSettingsStore();
const { t } = useI18n();
const doubleClick = computed(() => !props.active && settings.editorSettings.inactiveTabDoubleClickClose);
</script>
<template>
  <button
    type="button"
    :class="[compact ? 'compact-close-tab-button' : 'shrink-0 rounded p-0.5 hover:bg-muted-foreground/20', !compact && !active && (doubleClick ? 'opacity-0 group-hover:opacity-100 hover:opacity-100 focus-visible:opacity-100' : 'invisible')]"
    :aria-label="label"
    :title="doubleClick ? t('settings.inactiveTabDoubleClickClose') : label"
    @pointerdown.stop
    @click.stop="(!doubleClick || $event.detail === 0) && emit('close')"
    @dblclick.stop.prevent="doubleClick && emit('close')"
  >
    <X :class="compact ? 'h-2.5 w-2.5' : 'h-3 w-3'" />
  </button>
</template>
