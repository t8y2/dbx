<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { postgresTablePrivileges, type PostgresTableGrant } from "@/lib/table/postgresTableGrants";
const { t } = useI18n();
defineProps<{ roles: string[]; disabled: boolean }>();
const changes = defineModel<PostgresTableGrant[]>({ required: true });
</script>

<template>
  <div class="shrink-0 space-y-1 overflow-auto max-h-40">
    <button class="rounded border px-2 py-1 hover:bg-accent" type="button" :disabled="disabled" @click="changes = [...changes, { role: '', action: 'GRANT', privileges: [] }]">+ {{ t("userAdmin.grants") }}</button>
    <fieldset v-for="(entry, index) in changes" :key="index" :disabled="disabled" class="flex flex-wrap items-center gap-2">
      <select v-model="entry.action" class="rounded border bg-background px-1 py-1" :aria-label="t('userAdmin.grants')">
        <option>GRANT</option>
        <option>REVOKE</option>
      </select>
      <SearchableSelect
        v-model="entry.role"
        :options="roles"
        :disabled="disabled"
        :allow-custom="true"
        :trim-custom="false"
        :placeholder="t('userAdmin.memberRole')"
        :search-placeholder="t('structureEditor.ownerSearchPlaceholder')"
        :empty-text="t('structureEditor.ownerRolesEmpty')"
        trigger-class="w-[180px] max-w-[180px]"
      />
      <label v-for="privilege in postgresTablePrivileges" :key="privilege" class="flex items-center gap-1">
        <input v-model="entry.privileges" type="checkbox" :value="privilege" :disabled="!entry.privileges.includes(privilege) && changes.some((other) => other !== entry && other.role === entry.role && other.privileges.includes(privilege))" />{{ privilege }}
      </label>
      <button type="button" class="text-destructive" @click="changes = changes.filter((_, i) => i !== index)">{{ t("structureEditor.remove") }}</button>
    </fieldset>
  </div>
</template>
