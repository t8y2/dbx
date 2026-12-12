<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { Filter, Search, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

defineOptions({ inheritAttrs: false });
defineProps<{ label: string; placeholder: string; active: boolean; triggerClass: string }>();
const open = defineModel<boolean>("open", { required: true });
const search = defineModel<string>("search", { required: true });
const emit = defineEmits<{ enter: [] }>();
const { t } = useI18n();
const searchInput = ref<HTMLInputElement>();

function clearSearch() {
  search.value = "";
  searchInput.value?.focus();
}

function onSearchEnter(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  emit("enter");
}
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <Button type="button" variant="ghost" size="icon" :class="[triggerClass, active ? 'bg-primary/10 text-primary' : 'text-muted-foreground']" :title="label" :aria-label="label" v-bind="$attrs" @click.stop>
        <Filter class="size-[calc(var(--structure-icon-size)-2px)]" aria-hidden="true" />
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" class="w-56 max-w-[calc(100vw-24px)] max-h-(--reka-popover-content-available-height) overflow-hidden" @click.stop>
      <template v-if="open">
        <div class="flex h-8 shrink-0 items-center gap-2 rounded-md border border-input bg-background px-2 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/25">
          <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref="searchInput"
            v-model="search"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            class="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            :placeholder="placeholder"
            :aria-label="label"
            @keydown.enter="onSearchEnter"
          />
          <button v-if="search" type="button" class="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground" :aria-label="t('common.clear')" @click="clearSearch">
            <X class="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
        <slot />
      </template>
    </PopoverContent>
  </Popover>
</template>
