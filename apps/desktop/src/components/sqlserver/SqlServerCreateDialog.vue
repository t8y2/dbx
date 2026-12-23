<script setup lang="ts">
import { computed, ref, watch, type Component } from "vue";
import { useI18n } from "vue-i18n";
import { FileCode, Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export interface SqlServerCreateDialogPage {
  id: string;
  label: string;
  /** The page has the height of the dialog and scrolls its own lists, so that no scroll bar is inside another one. */
  fill?: boolean;
}

const props = defineProps<{
  open: boolean;
  title: string;
  icon?: Component;
  /** The color the icon has in the tree. */
  iconClass?: string;
  pages: SqlServerCreateDialogPage[];
  canSubmit: boolean;
  submitting?: boolean;
  /** Shows the properties of an existing object: the script can be opened, but nothing is executed. */
  readOnly?: boolean;
  loading?: boolean;
  error?: string;
  /** What is still missing before the object can be created. */
  hint?: string;
  /** Shown when the generated script leaves out passwords. */
  hasSecrets?: boolean;
}>();

const emit = defineEmits<{ "update:open": [open: boolean]; submit: []; script: [] }>();

const { t } = useI18n();
const activePage = ref(props.pages[0]?.id ?? "");
const showNavigation = computed(() => props.pages.length > 1);

watch(
  () => props.open,
  (open) => {
    if (open) activePage.value = props.pages[0]?.id ?? "";
  },
);

function updateOpen(open: boolean) {
  // Closing while the server is still working would hide whether the object was created.
  if (!open && props.submitting) return;
  emit("update:open", open);
}

function submit() {
  if (props.canSubmit && !props.submitting && !props.readOnly) emit("submit");
}
</script>

<template>
  <Dialog :open="open" @update:open="updateOpen">
    <DialogContent class="text-xs [&_[data-slot=button]]:text-xs [&_[data-slot=input]]:text-xs [&_[data-slot=label]]:text-xs [&_[data-slot=select-trigger]]:text-xs" :class="showNavigation ? 'sm:max-w-3xl' : 'sm:max-w-xl'" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle class="flex min-w-0 items-center gap-2 pr-8 text-sm">
          <component :is="icon" v-if="icon" class="h-4 w-4 shrink-0" :class="iconClass ?? 'text-primary'" />
          <span class="truncate" :title="title">{{ title }}</span>
        </DialogTitle>
      </DialogHeader>
      <form class="flex max-h-[65vh] min-h-0 gap-4" :class="showNavigation && (readOnly ? 'h-[22rem]' : 'h-[27rem]')" @submit.prevent="submit">
        <nav v-if="showNavigation" class="w-36 shrink-0 space-y-1 overflow-y-auto border-r pr-3" :aria-label="title">
          <button
            v-for="page in pages"
            :key="page.id"
            type="button"
            class="w-full rounded-md px-3 py-1.5 text-left text-xs transition-colors"
            :class="page.id === activePage ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
            :aria-current="page.id === activePage ? 'page' : undefined"
            :data-page="page.id"
            @click="activePage = page.id"
          >
            {{ page.label }}
          </button>
        </nav>
        <!-- The padding leaves room for the focus ring, which the scroll area would clip. -->
        <div class="-my-1 min-w-0 flex-1 overflow-y-auto px-1 py-1">
          <!-- v-show keeps what was typed when switching pages. -->
          <div v-if="loading" class="flex min-h-40 items-center justify-center" role="status"><Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" /></div>
          <section v-for="page in pages" v-show="!loading && page.id === activePage" :key="page.id" :class="page.fill ? 'h-full min-h-72' : 'space-y-3'">
            <slot :name="page.id" />
          </section>
        </div>
        <button type="submit" class="hidden" tabindex="-1" aria-hidden="true" />
      </form>
      <p v-if="error" role="alert" class="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{{ error }}</p>
      <DialogFooter>
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <Button type="button" variant="outline" :disabled="!canSubmit || submitting" data-action="script" @click="emit('script')">
            <FileCode class="h-3.5 w-3.5" />
            {{ t("sqlServerCreate.script") }}
          </Button>
          <span v-if="hint" class="min-w-0 truncate text-xs text-muted-foreground" :title="hint" data-hint>{{ hint }}</span>
          <span v-else-if="hasSecrets" class="text-xs text-muted-foreground">{{ t("sqlServerCreate.secretsOmitted") }}</span>
        </div>
        <Button type="button" variant="outline" :disabled="submitting" data-action="cancel" @click="updateOpen(false)">{{ t(readOnly ? "common.close" : "common.cancel") }}</Button>
        <Button v-if="!readOnly" type="button" :disabled="!canSubmit || submitting" data-action="submit" @click="submit">
          <Loader2 v-if="submitting" class="h-4 w-4 animate-spin" />
          {{ t("common.confirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
