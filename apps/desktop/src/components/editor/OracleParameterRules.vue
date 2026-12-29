<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { validOracleParameterRules, type OracleParameterRule } from "@/lib/sql/oracleParameterRules";

const rules = defineModel<OracleParameterRule[]>({ required: true });
const { t } = useI18n();
const name = ref("");
const template = ref("TO_DATE({value}, 'YYYY-MM-DD HH24:MI:SS')");
const next = computed(() => [...rules.value, { name: name.value.trim(), template: template.value.trim() }]);
const valid = computed(() => validOracleParameterRules(next.value));

function add() {
  if (!valid.value) return;
  rules.value = next.value;
  name.value = "";
}
</script>

<template>
  <div class="settings-item space-y-2 text-xs">
    <p class="font-medium">{{ t("sqlParameters.oracleRulesTitle") }}</p>
    <p class="text-muted-foreground">{{ t("sqlParameters.oracleRulesHelp", { slot: "{value}" }) }}</p>
    <div v-for="(rule, index) in rules" :key="rule.name" class="flex items-center gap-2">
      <span class="w-32 truncate" :title="rule.name">{{ rule.name }}</span>
      <code class="min-w-0 flex-1 break-all">{{ rule.template }}</code>
      <Button size="sm" type="button" variant="outline" @click="rules = rules.filter((_, i) => i !== index)">{{ t("common.delete") }}</Button>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <Input v-model="name" maxlength="48" class="w-32 text-xs" :aria-label="t('sqlParameters.type')" :placeholder="t('sqlParameters.type')" />
      <Input v-model="template" maxlength="192" class="min-w-48 flex-1 font-mono text-xs" :aria-label="t('sqlParameters.oracleRulesTitle')" @keydown.enter.prevent="add" />
      <Button type="button" size="sm" :disabled="!valid" @click="add">{{ t("common.confirm") }}</Button>
    </div>
    <p v-if="name.trim() && !valid" class="text-destructive" role="alert">{{ t("sqlParameters.oracleRulesInvalid") }}</p>
  </div>
</template>
