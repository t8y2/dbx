<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Eye, EyeOff } from "@lucide/vue";
import { Input } from "@/components/ui/input";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { revealSavedPassword } from "@/lib/backend/http";
import { isSavedCredential, passwordViewerEnabled } from "@/lib/security/passwordViewer";

defineOptions({ inheritAttrs: false });

const model = defineModel<string>();

const props = withDefaults(
  defineProps<{
    placeholder?: string;
    disabled?: boolean;
    class?: string;
    inputClass?: string;
    showToggle?: boolean;
    toggleTabIndex?: number;
    showLabel?: string;
    hideLabel?: string;
  }>(),
  {
    showToggle: true,
  },
);

const savedCredential = computed(() => isSavedCredential(model.value));
const revealedPassword = ref("");
const inputValue = computed({
  get: () => (savedCredential.value ? revealedPassword.value : model.value),
  set: (value: string | undefined) => {
    model.value = value;
  },
});
const visible = ref(false);
const revealing = ref(false);
const confirmReveal = ref(false);
const { t } = useI18n();
const showToggle = computed(() => props.showToggle && passwordViewerEnabled.value);
const toggleLabel = computed(() => (visible.value ? props.hideLabel || t("common.hidePassword") : props.showLabel || t("common.showPassword")));

watch(
  [model, showToggle],
  () => {
    revealedPassword.value = "";
    visible.value = false;
  },
  { flush: "sync" },
);

function toggleVisibility() {
  const reference = model.value;
  if (visible.value || !isSavedCredential(reference)) {
    visible.value = !visible.value;
    revealedPassword.value = "";
    return;
  }
  confirmReveal.value = true;
}

async function revealPassword() {
  const reference = model.value;
  if (!showToggle.value || disabledForReveal() || !isSavedCredential(reference)) return;
  revealing.value = true;
  try {
    const password = await revealSavedPassword(reference);
    if (model.value === reference && showToggle.value) {
      revealedPassword.value = password;
      visible.value = true;
    }
  } catch {
    revealedPassword.value = "";
  } finally {
    revealing.value = false;
  }
}

function disabledForReveal() {
  return props.disabled || revealing.value;
}
</script>

<template>
  <div :class="props.class" class="relative">
    <Input
      v-model="inputValue"
      data-password-input
      :type="visible && showToggle ? 'text' : 'password'"
      :placeholder="savedCredential ? '••••••••' : placeholder"
      :disabled="disabled"
      :readonly="savedCredential && visible"
      :class="[props.inputClass, showToggle ? 'pr-8' : undefined]"
      v-bind="$attrs"
    />
    <button
      v-if="showToggle"
      type="button"
      :disabled="disabled || revealing"
      :tabindex="toggleTabIndex"
      class="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
      :aria-label="toggleLabel"
      :title="toggleLabel"
      @click="toggleVisibility"
    >
      <Eye v-if="!visible" class="size-3.5" />
      <EyeOff v-else class="size-3.5" />
    </button>
  </div>
  <DangerConfirmDialog v-if="confirmReveal" v-model:open="confirmReveal" :title="t('common.showPassword')" :confirm-label="t('common.showPassword')" @confirm="revealPassword" />
</template>

<style scoped>
:deep(input[type="password"]::-ms-reveal),
:deep(input[type="password"]::-ms-clear) {
  display: none;
}

:deep(input[type="password"]::-webkit-credentials-auto-fill-button),
:deep(input[type="password"]::-webkit-caps-lock-indicator),
:deep(input[type="password"]::-webkit-contacts-auto-fill-button) {
  display: none !important;
  visibility: hidden;
  pointer-events: none;
}
</style>
