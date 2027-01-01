<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { gaussdbCreateModes } from "@/lib/database/gaussdbCreateCompatibility";

defineProps<{ disabled?: boolean }>();
const mode = defineModel<string>({ required: true });
const { t } = useI18n();
</script>

<template>
  <div class="grid min-w-0 gap-1.5">
    <label class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.gaussdbCreateMode") }}</label>
    <Select :model-value="mode || 'default'" :disabled="disabled" @update:model-value="mode = $event === 'default' ? '' : String($event)">
      <SelectTrigger data-gaussdb-create-mode :aria-label="t('contextMenu.gaussdbCreateMode')" class="h-8 w-full"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="default">{{ t("common.default") }}</SelectItem>
        <SelectItem v-for="code in gaussdbCreateModes.common" :key="code" :value="code">{{ code }}</SelectItem>
        <SelectGroup v-for="kind in ['centralized', 'distributed'] as const" :key="kind">
          <SelectLabel>{{ t(kind === "centralized" ? "contextMenu.gaussdbCentralized" : "contextMenu.gaussdbDistributed") }}</SelectLabel>
          <SelectItem v-for="code in gaussdbCreateModes[kind]" :key="code" :value="code">{{ code }}</SelectItem>
        </SelectGroup>
      </SelectContent>
    </Select>
  </div>
</template>
