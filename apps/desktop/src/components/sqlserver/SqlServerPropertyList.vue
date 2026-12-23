<script setup lang="ts">
export interface SqlServerProperty {
  key: string;
  label: string;
  value?: string | null;
  /** Explains why there is no value, instead of being one. */
  note?: boolean;
}

/** Read-only label and value rows, like the other object details dialogs. */
defineProps<{
  items: SqlServerProperty[];
}>();
</script>

<template>
  <dl class="overflow-hidden rounded-md border text-xs">
    <div v-for="item in items" :key="item.key" class="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 border-b px-3 py-2 last:border-b-0">
      <dt class="break-words text-muted-foreground">{{ item.label }}</dt>
      <dd class="min-w-0 select-text whitespace-pre-wrap break-words" :class="{ 'text-muted-foreground': item.note }" :data-property="item.key">{{ item.value || "-" }}</dd>
    </div>
  </dl>
</template>
