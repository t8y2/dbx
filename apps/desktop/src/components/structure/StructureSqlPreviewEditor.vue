<script setup lang="ts">
import QueryEditor from "@/components/editor/QueryEditor.vue";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import type { QueryEditorProps } from "@/components/editor/queryEditorTypes";

defineProps<Pick<QueryEditorProps, "databaseType" | "syntaxDialect" | "readOnly" | "autoFocus">>();
const sql = defineModel<string>({ required: true });
</script>

<template>
  <div class="flex min-h-24 flex-1 flex-col overflow-hidden rounded-md border bg-background" data-structure-sql-preview-editor>
    <QueryEditor v-model="sql" class="min-h-0 flex-1" :database-type="databaseType" :syntax-dialect="syntaxDialect" :format-dialect="sqlFormatDialectForDbType(databaseType)" :read-only="readOnly" :auto-focus="autoFocus ?? true" force-word-wrap hide-execution-controls />
  </div>
</template>
