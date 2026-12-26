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
  /** Without a frame, in the columns of SqlServerFormRow, for rows that stand above or between form fields. */
  plain?: boolean;
}>();
</script>

<template>
  <dl class="text-xs" :class="plain ? 'space-y-3' : 'overflow-hidden rounded-md border'">
    <div v-for="item in items" :key="item.key" class="grid" :class="plain ? 'grid-cols-[8rem_minmax(0,1fr)] gap-x-4' : 'grid-cols-[9rem_minmax(0,1fr)] gap-x-3 border-b px-3 py-2 last:border-b-0'">
      <dt class="break-words" :class="{ 'text-muted-foreground': !plain }">{{ item.label }}</dt>
      <dd class="min-w-0 select-text whitespace-pre-wrap break-words" :class="{ 'text-muted-foreground': item.note, 'px-2.5': plain }" :data-property="item.key">{{ item.value || "-" }}</dd>
    </div>
  </dl>
</template>
