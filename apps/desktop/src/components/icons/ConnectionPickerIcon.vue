<script setup lang="ts">
import { computed } from "vue";
import { getActivePinia } from "pinia";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import ConnectionIcon from "./ConnectionIcon.vue";
import ConnectionBadgeIcon from "./ConnectionBadgeIcon.vue";

const props = defineProps<{ connection?: ConnectionConfig }>();
const pinia = getActivePinia();
const badge = computed(() => pinia && useSettingsStore(pinia).editorSettings.sidebarConnectionIconStyle === "badge");
const connected = computed(() => !!(pinia && props.connection && useConnectionStore(pinia).connectedIds?.has(props.connection.id)));
</script>

<template>
  <ConnectionBadgeIcon v-if="badge" :connection="connection" :connected="connected" />
  <ConnectionIcon v-else :connection="connection" :class="{ 'saturate-50 opacity-70': pinia && !connected }" />
</template>
