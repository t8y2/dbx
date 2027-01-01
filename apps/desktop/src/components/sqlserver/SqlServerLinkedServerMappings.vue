<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import type { LinkedServerLoginMapping } from "@/lib/sqlserver/sqlServerLinkedServerScript";

/** Editable login mappings. The local login of one that is already on the server cannot be changed. */
const mappings = defineModel<LinkedServerLoginMapping[]>({ required: true });
defineProps<{ passwordPlaceholder?: (mapping: LinkedServerLoginMapping) => string | undefined }>();

const { t } = useI18n();
</script>

<template>
  <div class="flex items-center justify-between gap-2">
    <p class="min-w-0 font-medium">{{ t("tree.linkedServer.mappings") }}</p>
    <Button type="button" variant="outline" size="sm" data-action="add-mapping" @click="mappings.push({ localLogin: '', impersonate: false, remoteUser: '', remotePassword: '' })"><Plus />{{ t("tree.linkedServer.addMapping") }}</Button>
  </div>
  <table v-if="mappings.length" class="w-full table-fixed text-xs">
    <thead class="text-left text-xs text-muted-foreground">
      <tr>
        <th class="pb-1 font-normal">{{ t("tree.linkedServer.localLogin") }}</th>
        <th class="w-20 pb-1 text-center font-normal">{{ t("tree.linkedServer.impersonate") }}</th>
        <th class="pb-1 font-normal">{{ t("tree.linkedServer.remoteUser") }}</th>
        <th class="pb-1 font-normal">{{ t("tree.linkedServer.remotePassword") }}</th>
        <th class="w-9" />
      </tr>
    </thead>
    <tbody>
      <tr v-for="(mapping, index) in mappings" :key="index" data-mapping>
        <td class="py-0.5 pr-1">
          <span v-if="mapping.existing" class="break-words">{{ mapping.localLogin }}</span>
          <Input v-else v-model="mapping.localLogin" class="w-full" :aria-label="t('tree.linkedServer.localLogin')" />
        </td>
        <td class="text-center"><input v-model="mapping.impersonate" type="checkbox" class="h-3.5 w-3.5 accent-primary" :aria-label="t('tree.linkedServer.impersonate')" /></td>
        <td class="pr-1"><Input v-model="mapping.remoteUser" class="w-full" :disabled="mapping.impersonate" :aria-label="t('tree.linkedServer.remoteUser')" /></td>
        <td class="pr-1">
          <PasswordInput v-model="mapping.remotePassword" input-class="w-full" autocomplete="new-password" :placeholder="passwordPlaceholder?.(mapping)" :disabled="mapping.impersonate" :aria-label="t('tree.linkedServer.remotePassword')" />
        </td>
        <td>
          <Button type="button" variant="ghost" size="icon-sm" :aria-label="t('common.delete')" :title="t('common.delete')" @click="mappings.splice(index, 1)"><Trash2 /></Button>
        </td>
      </tr>
    </tbody>
  </table>
</template>
