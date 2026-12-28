<script setup lang="ts">
import { computed } from "vue";
import { I18nT, useI18n } from "vue-i18n";
import HelpTooltip from "@/components/ui/tooltip/HelpTooltip.vue";
import { useToast } from "@/composables/useToast";
import { openSavedSqlStorageDir } from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

const { t } = useI18n();
const { toast } = useToast();
const label = computed(() => t("sqlLibrary.storageHelp", { appData: t("sqlLibrary.storageAppData") }));

async function openAppData() {
  try {
    // Omitting the sync path opens the active DBX data directory.
    await openSavedSqlStorageDir();
  } catch (error) {
    toast(t("sqlLibrary.openDirectoryFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  }
}
</script>

<template>
  <HelpTooltip :label="label" side="bottom" :side-offset="4" :close-delay="250" trigger-class="h-4 w-4" content-class="max-w-[320px] whitespace-pre-line">
    <I18nT v-if="isTauriRuntime()" keypath="sqlLibrary.storageHelp" scope="global">
      <template #appData>
        <button type="button" class="cursor-pointer font-semibold text-sky-300 underline underline-offset-2 hover:text-sky-200 dark:text-sky-800 dark:hover:text-sky-950" :title="t('migration.openDataDir')" @mousedown.prevent @click.stop="openAppData">
          {{ t("sqlLibrary.storageAppData") }}
        </button>
      </template>
    </I18nT>
    <template v-else>{{ label }}</template>
  </HelpTooltip>
</template>
