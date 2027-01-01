<script setup lang="ts">
import { computed } from "vue";
import { Copy, TriangleAlert, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useToast } from "@/composables/useToast";

const { t } = useI18n();
const { toast } = useToast();

const props = withDefaults(
  defineProps<{
    message: string;
    variant?: "banner" | "centered" | "card";
    title?: string;
    hint?: { title: string; message: string };
    dismissible?: boolean;
    copyMode?: "icon" | "label";
  }>(),
  {
    variant: "banner",
    dismissible: false,
    copyMode: "icon",
  },
);

const emit = defineEmits<{
  dismiss: [];
}>();

const displayTitle = computed(() => props.title ?? t("grid.queryError"));

async function copy() {
  try {
    await copyToClipboard(props.message);
    toast(t("grid.copied"));
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}
</script>

<template>
  <!-- card: 通栏报错面板（标题行 + 正文，正文不再嵌套内框；上下与表格区和状态栏直接相接，不加外边距/圆角） -->
  <div v-if="variant === 'card'" class="border-t border-destructive/30 bg-destructive/10 px-3 py-2 shrink-0 select-text flex flex-col gap-1.5">
    <div class="flex items-center justify-between gap-2">
      <div data-native-clipboard class="flex items-center gap-1.5 font-medium text-xs text-destructive">
        <TriangleAlert class="h-3.5 w-3.5 text-destructive shrink-0" aria-hidden="true" />
        <span>{{ displayTitle }}</span>
      </div>
      <div class="flex items-center gap-0.5 shrink-0">
        <Button variant="ghost" size="sm" class="h-6 gap-1 px-1.5 text-[11px] text-destructive/80 hover:text-destructive hover:bg-destructive/15" :aria-label="t('grid.copy')" @click.stop="copy">
          <Copy class="h-3 w-3" />
          {{ t("grid.copy") }}
        </Button>
        <Button v-if="dismissible" variant="ghost" size="icon-sm" class="h-6 w-6 text-destructive/70 hover:text-destructive hover:bg-destructive/15" :aria-label="t('grid.dismiss')" @click.stop="emit('dismiss')">
          <X class="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
    <div data-native-clipboard class="max-h-40 overflow-y-auto text-xs font-mono leading-relaxed text-destructive/80 break-words whitespace-pre-wrap select-text cursor-text" @mousedown.stop @click.stop>
      {{ message }}
    </div>
  </div>

  <!-- banner: 紧凑内联横幅 -->
  <div v-else-if="variant === 'banner'" class="flex items-center gap-2 px-3 py-1.5 border-t bg-destructive/10 text-destructive text-xs shrink-0">
    <span data-native-clipboard class="flex-1 min-w-0 break-all">{{ message }}</span>
    <button v-if="copyMode === 'label'" type="button" class="shrink-0 hover:underline" :aria-label="t('grid.copy')" @click.stop="copy">
      {{ t("grid.copy") }}
    </button>
    <Button v-else variant="ghost" size="icon-sm" class="h-5 w-5 shrink-0 text-destructive/70 hover:text-destructive" :aria-label="t('grid.copy')" @click.stop="copy">
      <Copy class="h-3 w-3" />
    </Button>
    <button v-if="dismissible" type="button" class="shrink-0 hover:underline" @click.stop="emit('dismiss')">{{ t("grid.dismiss") }}</button>
  </div>

  <!-- centered: 居中占满 -->
  <div v-else class="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 px-6 text-center" :class="hint ? 'py-2' : 'py-4'">
    <TriangleAlert v-if="!hint" class="h-8 w-8 shrink-0 text-destructive/50" aria-hidden="true" />
    <!--
      The message box must NOT carry a fixed max-height cap: every ancestor up
      the results pane is overflow-hidden (DataGrid root/cell, splitpanes pane),
      so this box must scroll independently and the flex chain
      (flex-1 min-h-0) is what bounds it to the pane height. A fixed rem cap
      clips long error text with an unreachable scrollbar instead — see issue
      #7960. min-h-0 is the vertical shrink enabler; min-w-0 lets long
      unspaced backend tokens wrap instead of widening this centered child.
      Do not remove either.
    -->
    <div data-native-clipboard class="min-h-0 min-w-0 max-w-lg overflow-y-auto space-y-1 select-text text-destructive" @mousedown.stop @click.stop>
      <div class="flex items-center justify-center gap-1 text-sm font-medium"><TriangleAlert v-if="hint" class="size-4 shrink-0" aria-hidden="true" />{{ displayTitle }}</div>
      <div class="text-xs whitespace-pre-wrap break-words text-left cursor-text text-destructive/80 select-text">{{ message }}</div>
    </div>
    <p v-if="hint" data-native-clipboard class="max-h-[38%] max-w-lg shrink-0 overflow-y-auto text-left text-xs leading-relaxed select-text text-muted-foreground">
      <strong class="font-medium text-foreground">{{ hint.title }}</strong> · {{ hint.message }}
    </p>
    <div class="shrink-0 flex flex-wrap items-center justify-center gap-2 text-foreground">
      <Button variant="outline" size="sm" class="h-7 gap-1.5 px-2 text-xs" @click.stop="copy">
        <Copy class="h-3.5 w-3.5" />
        {{ t("grid.copy") }}
      </Button>
      <slot name="actions" />
    </div>
  </div>
</template>
