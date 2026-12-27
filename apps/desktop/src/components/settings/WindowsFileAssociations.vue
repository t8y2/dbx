<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

const { t } = useI18n();
const extensions = ["sql", "db", "sqlite", "sqlite3", "duckdb"];
const registered = ref<string[]>();
const busy = ref(false);
const error = ref("");

async function refresh(change?: { extension: string; enabled: boolean }) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const { windowsFileAssociations } = await import("@/lib/backend/tauri");
    registered.value = await windowsFileAssociations(change);
  } catch (cause) {
    registered.value = undefined;
    error.value = String(cause);
  } finally {
    busy.value = false;
  }
}

async function openDefaults() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const { openWindowsDefaultApps } = await import("@/lib/backend/tauri");
    await openWindowsDefaultApps();
  } catch (cause) {
    error.value = String(cause);
  } finally {
    busy.value = false;
  }
}

onMounted(() => refresh());
</script>

<template>
  <fieldset class="min-w-0 space-y-2">
    <legend class="text-sm font-medium">{{ t("settings.windowsFileAssociations") }}</legend>
    <p class="text-xs text-muted-foreground">{{ t("settings.windowsFileAssociationsHint") }}</p>
    <div v-if="registered" class="flex flex-wrap gap-x-4 gap-y-2">
      <label v-for="ext in extensions" :key="ext" class="flex items-center gap-1.5 text-xs">
        <Switch :model-value="registered.includes(ext)" :aria-label="'.' + ext" :disabled="busy" @update:model-value="(enabled) => refresh({ extension: ext, enabled })" />
        .{{ ext }}
      </label>
    </div>
    <p v-if="error" role="alert" class="break-all text-xs text-destructive">{{ error }}</p>
    <div class="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" type="button" :disabled="busy" @click="openDefaults">
        {{ t("settings.windowsDefaultApps") }}
      </Button>
      <Button v-if="!registered && !busy" variant="outline" size="sm" type="button" @click="refresh()">{{ t("common.retry") }}</Button>
    </div>
  </fieldset>
</template>
