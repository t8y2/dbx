<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { SidebarActivation, SidebarTableDoubleClickAction } from "@/lib/sidebar/treeNodeClick";
import { SIDEBAR_ACTIVATION_SCOPES, type SidebarActivationOverrides, type SidebarActivationScope } from "@/lib/sidebar/sidebarActivation";

defineProps<{ activation: SidebarActivation; columnAction: "structure" | "query"; tableDoubleClickAction: SidebarTableDoubleClickAction }>();
const overrides = defineModel<SidebarActivationOverrides>("overrides", { required: true });
const emit = defineEmits<{ "update:activation": [value: SidebarActivation]; "update:columnAction": [value: "structure" | "query"] }>();
const { t } = useI18n();
const scopeLabels = {
  connection: "settings.sidebarActivationScopeConnection",
  database: "settings.sidebarActivationScopeDatabase",
  table: "settings.sidebarActivationScopeTable",
};

function updateOverride(scope: SidebarActivationScope, value: unknown) {
  const next = { ...overrides.value };
  if (value === "single" || value === "double") next[scope] = value;
  else delete next[scope];
  overrides.value = next;
}
</script>

<template>
  <div class="space-y-5">
    <div class="space-y-2">
      <Label>{{ t("settings.sidebarActivation") }}</Label>
      <div class="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" class="h-auto justify-start border p-3" :class="activation === 'single' ? 'dbx-choice-selected' : ''" @click="emit('update:activation', 'single')">
          <div class="text-left">
            <div class="text-sm font-medium">
              {{ t("settings.sidebarActivationSingle") }}
            </div>
            <div class="text-xs text-muted-foreground">
              {{ t("settings.sidebarActivationSingleDescription") }}
            </div>
          </div>
        </Button>
        <Button type="button" variant="outline" class="h-auto justify-start border p-3" :class="activation === 'double' ? 'dbx-choice-selected' : ''" @click="emit('update:activation', 'double')">
          <div class="text-left">
            <div class="text-sm font-medium">
              {{ t("settings.sidebarActivationDouble") }}
            </div>
            <div class="text-xs text-muted-foreground">
              {{ t("settings.sidebarActivationDoubleDescription") }}
            </div>
          </div>
        </Button>
      </div>
    </div>

    <fieldset class="space-y-2">
      <legend class="text-sm font-medium">{{ t("settings.sidebarActivationOverrides") }}</legend>
      <div v-for="scope in SIDEBAR_ACTIVATION_SCOPES" :key="scope" class="flex items-center justify-between gap-3">
        <Label :for="`sidebar-activation-${scope}`">{{ t(scopeLabels[scope]) }}</Label>
        <Select :model-value="overrides[scope] ?? 'inherit'" :disabled="scope === 'table' && tableDoubleClickAction !== 'default'" @update:model-value="updateOverride(scope, $event)">
          <SelectTrigger :id="`sidebar-activation-${scope}`" class="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="inherit">{{ t("settings.sidebarActivationInherit") }}</SelectItem>
            <SelectItem value="single">{{ t("settings.sidebarActivationSingle") }}</SelectItem>
            <SelectItem value="double">{{ t("settings.sidebarActivationDouble") }}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <p v-if="tableDoubleClickAction !== 'default'" class="text-xs text-muted-foreground">{{ t("settings.sidebarActivationTableOverrideUnavailable") }}</p>
    </fieldset>

    <div class="space-y-2">
      <Label for="sidebar-column-double-click-action">{{ t("settings.sidebarColumnDoubleClickAction") }}</Label>
      <Select :model-value="columnAction" @update:model-value="(value) => emit('update:columnAction', value === 'query' ? 'query' : 'structure')">
        <SelectTrigger id="sidebar-column-double-click-action"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="structure">{{ t("settings.sidebarColumnDoubleClickStructure") }}</SelectItem>
          <SelectItem value="query">{{ t("settings.sidebarColumnDoubleClickQuery") }}</SelectItem>
        </SelectContent>
      </Select>
      <p class="text-xs text-muted-foreground">{{ t("settings.sidebarColumnDoubleClickDescription") }}</p>
    </div>
  </div>
</template>
