<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
  (e: "set-schema", value: string): void;
  (e: "set-selected-schemas", value: string[]): void;
}>();

const { t } = useI18n();

function connectionIconType(id: string) {
  const config = props.sqlConnections.find((connection) => connection.id === id);
  return config?.driver_profile || config?.db_type || "mysql";
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2">
    <Select :model-value="connectionId" @update:model-value="(value: any) => emit('set-connection', String(value))">
      <SelectTrigger class="h-8 w-48 text-xs">
        <div v-if="connectionId" class="flex min-w-0 items-center gap-2">
          <DatabaseIcon :db-type="connectionIconType(connectionId)" class="w-3.5 h-3.5 shrink-0" />
          <span class="truncate">{{ selectedConnection?.name }}</span>
        </div>
        <SelectValue v-else :placeholder="t('diagram.selectConnection')" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem v-for="connection in sqlConnections" :key="connection.id" :value="connection.id">
          <div class="flex min-w-0 items-center gap-2">
            <DatabaseIcon :db-type="connection.driver_profile || connection.db_type" class="w-3.5 h-3.5 shrink-0" />
            <ConnectionGroupBadge :connection-id="connection.id" />
            <span class="min-w-0 flex-1 truncate">{{ connection.name }}</span>
          </div>
        </SelectItem>
      </SelectContent>
    </Select>

    <Select :model-value="database" :disabled="!databases.length || loadingDatabases" @update:model-value="(value: any) => emit('set-database', String(value))">
      <SelectTrigger class="h-8 w-44 text-xs">
        <SelectValue :placeholder="loadingDatabases ? t('common.loading') : t('diagram.selectDatabase')" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem v-for="db in databases" :key="db" :value="db">{{ db }}</SelectItem>
      </SelectContent>
    </Select>

    <DiagramSchemaSelect v-if="isSchemaAware" :schemas="schemas" :selected-schemas="selectedSchemas || (schema ? [schema] : [])" :loading="loadingSchemas" :disabled="!schemas.length || loadingSchemas" @update:selected-schemas="(value: string[]) => emit('set-selected-schemas', value)" />
  </div>
</template>
