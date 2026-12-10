<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Eye, EyeOff } from "@lucide/vue";
import { cn } from "@/lib/common/utils";
import { isSavedCredential, passwordViewerEnabled } from "@/lib/security/passwordViewer";

defineOptions({ inheritAttrs: false });

const model = defineModel<string>();

const props = withDefaults(
  defineProps<{
    placeholder?: string;
    savedPlaceholder?: string;
    disabled?: boolean;
    class?: string;
    textareaClass?: string;
    showToggle?: boolean;
    showLabel?: string;
    hideLabel?: string;
  }>(),
  {
    showToggle: true,
  },
);

const savedCredential = computed(() => isSavedCredential(model.value));
const inputValue = computed({
  get: () => (savedCredential.value ? "" : model.value),
  set: (value: string) => {
    model.value = value;
  },
});
const visible = ref(false);
const { t } = useI18n();
const showToggle = computed(() => props.showToggle && passwordViewerEnabled.value && !savedCredential.value);
const toggleLabel = computed(() => (visible.value ? props.hideLabel || t("common.hidePassword") : props.showLabel || t("common.showPassword")));
</script>

<template>
  <div :class="cn('relative', props.class)">
    <textarea
      v-model="inputValue"
      data-password-textarea
      :placeholder="savedCredential ? savedPlaceholder || '••••••••' : placeholder"
      :disabled="disabled"
      v-bind="$attrs"
      :class="
        cn(
          'min-h-20 w-full resize-y rounded-md border border-input bg-transparent py-2 pl-2.5 pr-9 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50',
          props.textareaClass,
          { 'secret-masked': !visible || !showToggle },
        )
      "
      autocomplete="off"
      autocapitalize="off"
      :spellcheck="false"
    />
    <button v-if="showToggle" type="button" :disabled="disabled" class="absolute right-2 top-2.5 text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-50" :aria-label="toggleLabel" :title="toggleLabel" :aria-pressed="visible" @click="visible = !visible">
      <Eye v-if="!visible" class="size-3.5" />
      <EyeOff v-else class="size-3.5" />
    </button>
  </div>
</template>

<style scoped>
.secret-masked {
  -webkit-text-security: disc;
}
</style>
