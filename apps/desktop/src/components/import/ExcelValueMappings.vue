<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ExcelValueRule } from "@/lib/table/excelValueMappings";

const { t } = useI18n();
defineProps<{ columns: string[]; invalid: boolean }>();
const rules = defineModel<ExcelValueRule[]>({ required: true });
</script>

<template>
  <div class="space-y-2 border-t p-2 text-xs">
    <Button type="button" variant="outline" size="sm" :disabled="!columns.length" @click="rules = [...rules, { column: columns[0]!, from: '', to: '' }]"> <Plus class="size-3.5" />{{ t("tableImport.excelRuleAdd") }} </Button>
    <p v-if="rules.length" class="text-muted-foreground">{{ t("tableImport.excelRuleHint") }}</p>
    <div v-if="rules.length" class="max-h-44 space-y-1 overflow-auto">
      <div v-for="(rule, index) in rules" :key="index" class="grid grid-cols-[1fr_1fr_1fr_auto] items-center gap-1.5" data-excel-rule>
        <select v-model="rule.column" :aria-label="t('tableImport.sourceColumn')" class="h-7 min-w-0 rounded-md border bg-background px-1">
          <option v-if="!columns.includes(rule.column)" disabled :value="rule.column">{{ rule.column }} ({{ t("tableImport.skipColumn") }})</option>
          <option v-for="column in columns" :key="column" :value="column">{{ column }}</option>
        </select>
        <Input v-model="rule.from" :disabled="!columns.includes(rule.column)" class="h-7 text-xs" :placeholder="t('tableImport.excelRuleFrom')" :aria-label="t('tableImport.excelRuleFrom')" />
        <Input v-model="rule.to" :disabled="!columns.includes(rule.column)" class="h-7 text-xs" :placeholder="t('tableImport.excelRuleTo')" :aria-label="t('tableImport.excelRuleTo')" />
        <Button type="button" size="icon" variant="ghost" class="size-7" :aria-label="t('common.delete')" @click="rules = rules.filter((_, i) => i !== index)"><Trash2 class="size-3.5" /></Button>
      </div>
    </div>
    <p role="alert" v-if="invalid" class="text-destructive">{{ t("tableImport.excelRuleInvalid") }}</p>
  </div>
</template>
