<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import PlDebugParamsPanel from "./PlDebugParamsPanel.vue";
import PlDebugCompilePanel from "./PlDebugCompilePanel.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { usePlDebugStore } from "@/stores/plDebugStore";
import type { PlDebugInspectResult } from "@/lib/debug/plDebugProtocol";
import i18n from "@/i18n";

const store = usePlDebugStore();
const connections = useConnectionStore();
const emit = defineEmits<{ started: []; edit: [] }>();

const inspection = ref<PlDebugInspectResult | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
let loadToken = 0;
let prepareTypes = false;

const target = computed(() => store.workspaceTarget);
const connectionRevision = computed(() => (target.value ? connections.connectionStateRevision(target.value.connectionId) : null));

async function refreshPreview() {
  const current = target.value;
  // Only the newest launch may publish parameters: a second "Debug" click
  // while the first metadata query is still running must win.
  const token = ++loadToken;
  inspection.value = null;
  loadError.value = null;
  if (!current) return;
  const revision = connectionRevision.value;
  const isCurrent = () => token === loadToken && target.value === current && connectionRevision.value === revision;
  loading.value = true;
  try {
    if (current.objectType !== "ANONYMOUS" && current.objectType !== "PROCEDURE" && current.objectType !== "FUNCTION") throw new Error(i18n.global.t("plDebug.launch.unsupported"));
    const loaded = await store.inspectTarget(
      current.connectionId,
      current.database,
      current.objectType === "ANONYMOUS" ? undefined : { schema: current.schema, objectType: current.objectType, objectName: current.objectName, packageName: current.packageName, ...(prepareTypes ? { metadataPreparation: "type_only" as const } : {}) },
    );
    if (!isCurrent()) return;
    inspection.value = loaded;
  } catch (caught) {
    if (!isCurrent()) return;
    loadError.value = String(caught);
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

watch(
  () => [target.value, connectionRevision.value, store.workspaceProtected] as const,
  ([current, revision, protectedWorkspace], previous) => {
    if (current !== previous?.[0]) prepareTypes = false;
    if (protectedWorkspace) {
      loadToken += 1;
      loading.value = false;
      if (revision !== previous?.[1] || current !== previous?.[0]) inspection.value = null;
    } else if (revision !== previous?.[1] || current !== previous?.[0] || !inspection.value) {
      void refreshPreview();
    }
  },
  { immediate: true },
);
onScopeDispose(() => {
  loadToken += 1;
});

function prepareTypePreview() {
  if (!target.value || !["oracle", "oceanbase-oracle"].includes(target.value.databaseType ?? "") || target.value.objectType === "ANONYMOUS") return;
  prepareTypes = true;
  void refreshPreview();
}
</script>

<template>
  <PlDebugParamsPanel
    v-if="target"
    :object-type="target.objectType"
    :object-name="target.objectName"
    :package-name="target.packageName"
    :source="target.source"
    :schema="target.schema"
    :preview="inspection"
    :loading="loading"
    :load-error="loadError"
    :database="target.database"
    :connection-id="target.connectionId"
    :connection-revision="connectionRevision"
    :allow-type-preparation="['oracle', 'oceanbase-oracle'].includes(target.databaseType ?? '') && target.objectType !== 'ANONYMOUS'"
    @started="emit('started')"
    @recover="emit('started')"
    @refresh="refreshPreview"
    @prepare-types="prepareTypePreview"
  >
    <template #compilation="{ starting }">
      <PlDebugCompilePanel v-if="['oracle', 'oceanbase-oracle'].includes(target.databaseType ?? '') && target.objectType !== 'ANONYMOUS'" :target="target" open :preparing="loading || starting" @edit="emit('edit')" />
    </template>
  </PlDebugParamsPanel>
</template>
