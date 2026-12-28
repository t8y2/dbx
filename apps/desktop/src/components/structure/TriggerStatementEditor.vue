<script setup lang="ts">
import { Maximize2, Minimize2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import QueryEditor from "@/components/editor/QueryEditor.vue";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import type { QueryEditorProps } from "@/components/editor/queryEditorTypes";

defineProps<Pick<QueryEditorProps, "databaseType" | "syntaxDialect" | "readOnly">>();
const statement = defineModel<string>({ required: true });
const expanded = defineModel<boolean>("expanded", { required: true });
const { t } = useI18n();
</script>

<template>
  <section class="mt-1.5 flex min-h-40 flex-1 flex-col overflow-hidden rounded-[6px] border" data-trigger-statement-editor>
    <div class="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b px-2 py-0.5 text-xs text-muted-foreground">
      <span>{{ t("structureEditor.triggerStatement") }}</span>
      <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :aria-expanded="expanded" :aria-label="t(expanded ? 'common.collapse' : 'common.expand')" :title="t(expanded ? 'common.collapse' : 'common.expand')" @click="expanded = !expanded">
        <Minimize2 v-if="expanded" class="size-3.5" />
        <Maximize2 v-else class="size-3.5" />
      </Button>
    </div>
    <QueryEditor v-model="statement" class="min-h-0 flex-1" :database-type="databaseType" :syntax-dialect="syntaxDialect" :format-dialect="sqlFormatDialectForDbType(databaseType)" :read-only="readOnly" :auto-focus="false" force-word-wrap hide-execution-controls />
  </section>
</template>
