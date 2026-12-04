<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronDown, Layers, Link2, Network, Plus, Search, Table2, X, ZoomIn, ZoomOut, LayoutGrid } from "@lucide/vue";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import DiagramDatabaseSelector from "./DiagramDatabaseSelector.vue";
import type { ConnectionConfig } from "@/types/database";

const { t } = useI18n();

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
  loadingDiagram: boolean;
  diagramReady: boolean;
  tablesCount: number;
  diagramMode: "table" | "engineering";
  tableSearch: string;
  showMatchPanel: boolean;
  showLayersPanel: boolean;
  showAllTables: boolean;
  focusTableName: string;
  canCreateTable?: boolean;
  canAddTables?: boolean;
}>();

const emit = defineEmits<{
  (e: "set-connection", value: string): void;
  (e: "set-database", value: string): void;
  (e: "set-schema", value: string): void;
  (e: "set-selected-schemas", value: string[]): void;
  (e: "update:table-search", value: string): void;
  (e: "set-diagram-mode", value: "table" | "engineering"): void;
  (e: "toggle-match-panel"): void;
  (e: "toggle-layers-panel"): void;
  (e: "toggle-show-all-tables"): void;
  (e: "zoom-out"): void;
  (e: "zoom-in"): void;
  (e: "auto-layout"): void;
  (e: "create-table"): void;
  (e: "add-tables"): void;
}>();
</script>

<template>
  <div class="flex items-center gap-2 border-b px-3 py-2 shrink-0 overflow-x-auto">
    <DiagramDatabaseSelector
      :connection-id="connectionId"
      :database="database"
      :schema="schema"
      :selected-schemas="selectedSchemas"
      :databases="databases"
      :schemas="schemas"
      :sql-connections="sqlConnections"
      :selected-connection="selectedConnection"
      :is-schema-aware="isSchemaAware"
      :loading-databases="loadingDatabases"
      :loading-schemas="loadingSchemas"
      @set-connection="(value) => emit('set-connection', value)"
      @set-database="(value) => emit('set-database', value)"
      @set-selected-schemas="(value) => emit('set-selected-schemas', value)"
    />

    <div class="relative min-w-40 flex-1">
      <Search class="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input :model-value="tableSearch" @update:model-value="(value) => emit('update:table-search', String(value))" class="h-8 pl-7 pr-9 text-xs" :placeholder="t('diagram.searchTables')" />
      <button v-if="tableSearch" type="button" class="absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-muted-foreground/20 hover:bg-muted-foreground/40 flex items-center justify-center transition-colors" @click="emit('update:table-search', '')">
        <X class="h-3 w-3 text-muted-foreground" />
      </button>
    </div>

    <DropdownMenu>
      <DropdownMenuTrigger as-child>
        <Button variant="outline" size="sm" class="h-8 shrink-0 gap-1.5 px-2 text-xs" v-app-tooltip="t('diagram.display')" :aria-label="t('diagram.display')">
          <Table2 v-if="diagramMode === 'table'" class="h-3.5 w-3.5" />
          <Network v-else class="h-3.5 w-3.5" />
          <span>{{ t("diagram.display") }}</span>
          <ChevronDown class="h-3 w-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" class="w-48">
        <DropdownMenuLabel>{{ t("diagram.display") }}</DropdownMenuLabel>
        <DropdownMenuRadioGroup :model-value="diagramMode" @update:model-value="(value) => value && emit('set-diagram-mode', value as 'table' | 'engineering')">
          <DropdownMenuRadioItem value="table" class="gap-2">
            <Table2 class="h-3.5 w-3.5" />
            {{ t("diagram.tableMode") }}
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="engineering" class="gap-2">
            <Network class="h-3.5 w-3.5" />
            {{ t("diagram.engineeringMode") }}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>

    <Button v-if="canAddTables" variant="outline" size="sm" class="h-8 shrink-0 px-2 text-xs" :disabled="loadingDiagram" @click="emit('add-tables')">
      <Plus class="mr-1 h-3.5 w-3.5" />
      {{ t("diagram.addTables") }}
    </Button>
    <Button variant="outline" size="sm" class="h-8 px-2 text-xs" :disabled="!diagramReady || canCreateTable === false" v-app-tooltip="canCreateTable === false ? t('diagram.createTableNotSupported') : t('diagram.createTable')" @click="emit('create-table')">
      <Plus class="mr-1 h-3.5 w-3.5" />
      {{ t("diagram.createTable") }}
    </Button>

    <Button variant="outline" size="sm" class="h-8 px-2 text-xs" :disabled="tablesCount === 0" v-app-tooltip="t('diagram.modelRelationships')" :class="showMatchPanel ? 'bg-primary/10 border-primary text-primary' : ''" @click="emit('toggle-match-panel')">
      <Link2 class="mr-1 h-3.5 w-3.5" />
      {{ t("diagram.modelRelationships") }}
    </Button>

    <Button v-if="diagramMode === 'table'" variant="outline" size="sm" class="h-8 px-2 text-xs" :disabled="!diagramReady" v-app-tooltip="t('diagram.layers')" :class="showLayersPanel ? 'bg-primary/10 border-primary text-primary' : ''" @click="emit('toggle-layers-panel')">
      <Layers class="mr-1 h-3.5 w-3.5" />
      {{ t("diagram.layers") }}
    </Button>

    <Button variant="outline" size="sm" class="h-8 px-2 text-xs" :disabled="tablesCount === 0" v-app-tooltip="t('diagram.autoLayout')" @click="emit('auto-layout')">
      <LayoutGrid class="mr-1 h-3.5 w-3.5" />
      {{ t("diagram.autoLayout") }}
    </Button>

    <Button v-if="focusTableName && tablesCount > 0" :disabled="loadingDiagram" variant="outline" size="sm" class="h-8 px-2 text-xs" @click="emit('toggle-show-all-tables')">
      {{ showAllTables ? t("diagram.relatedTables") : t("diagram.allTables") }}
    </Button>
  </div>
</template>
