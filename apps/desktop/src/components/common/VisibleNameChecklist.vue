<script setup lang="ts">
import { Asterisk, CheckSquare, Square } from "@lucide/vue";
import { RecycleScroller } from "vue-virtual-scroller";

// Checklist of database/schema names for the visible-objects pickers. A ProxySQL
// front end can list tens of thousands of databases, so only the rows in view
// are mounted. Names matched by a wildcard pattern are always shown and render
// as locked checks.
defineProps<{
  names: readonly string[];
  selected: ReadonlySet<string>;
  locked: ReadonlySet<string>;
  lockedTitle: string;
}>();

const emit = defineEmits<{ toggle: [name: string] }>();
</script>

<template>
  <RecycleScroller class="h-full" :items="names" :item-size="32" :key-field="(name: string) => name" :buffer="320" :skip-hover="true">
    <template #default="{ item: name }">
      <button
        type="button"
        class="flex h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none aria-disabled:cursor-default"
        :aria-disabled="locked.has(name) || undefined"
        :title="locked.has(name) ? lockedTitle : undefined"
        :data-visible-database-row="name"
        @click="emit('toggle', name)"
      >
        <CheckSquare v-if="locked.has(name)" class="h-4 w-4 shrink-0 text-muted-foreground" />
        <CheckSquare v-else-if="selected.has(name)" class="h-4 w-4 shrink-0 text-primary" />
        <Square v-else class="h-4 w-4 shrink-0 text-muted-foreground" />
        <span class="truncate">{{ name }}</span>
        <Asterisk v-if="locked.has(name)" class="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>
    </template>
  </RecycleScroller>
</template>
