<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ChevronDown, Database } from "@lucide/vue";
import DatabaseIcon from "@/components/icons/DatabaseIcon.vue";
import ConnectionGroupBadge from "@/components/connection/ConnectionGroupBadge.vue";
import DiagramSchemaSelect from "./DiagramSchemaSelect.vue";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{
  connectionId: string;
  database: string;
  schema: string;
  selectedSchemas?: string[];
  databases: string[];
  schemas: string[];
  sqlConnections: ConnectionConfig[];
  selectedConnection: ConnectionConfig | undefined;
  isSchemaAware: boolean;
  loadingDatabases: boolean;
  loadingSchemas: boolean;
}>();

const emit = defineEmits<{
  (e: "set-connection", value: string): void;
  (e: "set-database", value: string): void;
  (e: "set-selected-schemas", value: string[]): void;
}>();

const { t } = useI18n();

const databasePickerLabel = computed(() => {
  const parts = [props.selectedConnection?.name, props.database].filter(Boolean);
  return parts.length ? parts.join(" · ") : t("diagram.selectConnection");
});

const schemaPickerLabel = computed(() => {
  const selected = props.selectedSchemas?.length ? props.selectedSchemas : props.schema ? [props.schema] : [];
  return selected.length ? selected.join(", ") : t("diagram.selectSchema");
});

const databasePickerTitle = computed(() => `${databasePickerLabel.value}\n${schemaPickerLabel.value}`);

function connectionIconType(id: string) {
  const config = props.sqlConnections.find((connection) => connection.id === id);
  return config?.driver_profile || config?.db_type || "mysql";
}
</script>

<template>
  <div class="shrink-0">
    <Popover>
      <PopoverTrigger as-child>
        <Button variant="outline" size="sm" class="h-5 min-h-8 min-w-0 max-w-50 justify-start gap-1.5 px-1.5 py-1 text-[11px]" v-app-tooltip="databasePickerTitle" :aria-label="databasePickerTitle">
          <DatabaseIcon v-if="connectionId" :db-type="connectionIconType(connectionId)" class="h-5 w-5 shrink-0" />
          <Database v-else class="h-5 w-5 shrink-0 text-muted-foreground" />
          <span class="flex min-w-0 flex-1 flex-col items-start leading-tight text-left">
            <span class="w-full truncate">{{ databasePickerLabel }}</span>
            <span class="w-full truncate text-[10px] text-muted-foreground" v-app-tooltip="schemaPickerLabel">{{ schemaPickerLabel }}</span>
          </span>
          <ChevronDown class="h-3 w-3 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" class="w-60 space-y-0">
        <div class="space-y-0">
          <label class="text-[11px] font-medium text-muted-foreground">{{ t("diagram.selectConnection") }}</label>
          <Select class="w-full" :model-value="connectionId" @update:model-value="(value: any) => emit('set-connection', String(value))">
            <SelectTrigger class="h-7 w-full text-[11px]">
              <div v-if="connectionId" class="flex min-w-0 items-center gap-2">
                <DatabaseIcon :db-type="connectionIconType(connectionId)" class="h-3 w-3 shrink-0" />
                <span class="truncate">{{ selectedConnection?.name }}</span>
              </div>
              <SelectValue v-else :placeholder="t('diagram.selectConnection')" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="connection in sqlConnections" :key="connection.id" :value="connection.id">
                <div class="flex min-w-0 items-center gap-2">
                  <DatabaseIcon :db-type="connection.driver_profile || connection.db_type" class="h-3.5 w-3.5 shrink-0" />
                  <ConnectionGroupBadge :connection-id="connection.id" />
                  <span class="min-w-0 flex-1 truncate">{{ connection.name }}</span>
                </div>
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div class="space-y-0">
          <label class="text-[11px] font-medium text-muted-foreground">{{ t("diagram.selectDatabase") }}</label>
          <Select class="w-full" :model-value="database" :disabled="!databases.length || loadingDatabases" @update:model-value="(value: any) => emit('set-database', String(value))">
            <SelectTrigger class="h-7 w-full text-[11px]">
              <SelectValue :placeholder="loadingDatabases ? t('common.loading') : t('diagram.selectDatabase')" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="db in databases" :key="db" :value="db">{{ db }}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div v-if="isSchemaAware" class="space-y-0">
          <label class="text-[11px] font-medium text-muted-foreground">{{ t("diagram.selectSchema") }}</label>
          <DiagramSchemaSelect class="w-full" :schemas="schemas" :selected-schemas="selectedSchemas || (schema ? [schema] : [])" :loading="loadingSchemas" :disabled="!schemas.length || loadingSchemas" @update:selected-schemas="(value: string[]) => emit('set-selected-schemas', value)" />
        </div>
      </PopoverContent>
    </Popover>
  </div>
</template>
