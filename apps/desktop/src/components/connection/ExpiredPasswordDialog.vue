<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { KeyRound } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import { translateBackendError } from "@/i18n/backend-errors";
import { formatError } from "@/lib/backend/errorUtils";
import { useExpiredPasswordPromptStore } from "@/stores/expiredPasswordPromptStore";

const { t } = useI18n();
const promptStore = useExpiredPasswordPromptStore();

const newPassword = ref("");
const confirmPassword = ref("");
const updateSavedPassword = ref(true);
const submitting = ref(false);
const errorText = ref("");

const open = computed({
  get: () => !!promptStore.pending,
  set: (value: boolean) => {
    if (!value && promptStore.pending && !submitting.value) promptStore.cancel();
  },
});

const descriptionText = computed(() => {
  const pending = promptStore.pending;
  if (!pending) return "";
  if (pending.username) {
    return t("connection.expiredPasswordMessageWithUser", {
      connection: pending.connectionName,
      username: pending.username,
    });
  }
  return t("connection.expiredPasswordMessage", {
    connection: pending.connectionName,
  });
});

// Reset form state for each new prompt (including the next item in the queue).
watch(
  () => promptStore.pending,
  (pending) => {
    newPassword.value = "";
    confirmPassword.value = "";
    updateSavedPassword.value = pending?.defaultUpdateSavedPassword ?? true;
    submitting.value = false;
    errorText.value = "";
  },
);

async function submit() {
  const pending = promptStore.pending;
  if (!pending || submitting.value) return;
  errorText.value = "";

  if (!newPassword.value) {
    errorText.value = t("connection.expiredPasswordRequired");
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    errorText.value = t("connection.expiredPasswordMismatch");
    return;
  }

  submitting.value = true;
  try {
    await pending.onSubmit(newPassword.value);
    promptStore.complete(newPassword.value, updateSavedPassword.value);
  } catch (error) {
    errorText.value = translateBackendError(t, formatError(error));
  } finally {
    submitting.value = false;
  }
}

function cancel() {
  if (submitting.value) return;
  promptStore.cancel();
}
</script>

<template>
  <Dialog v-model:open="open" @escape-key-down.prevent @interact-outside.prevent>
    <DialogContent class="sm:max-w-[440px]" :show-close-button="false">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <KeyRound class="h-5 w-5" />
          {{ t("connection.expiredPasswordTitle") }}
        </DialogTitle>
        <DialogDescription class="text-muted-foreground">
          {{ descriptionText }}
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3 py-1">
        <div class="space-y-1.5">
          <Label for="expired-new-password" class="text-xs font-medium text-foreground">
            {{ t("connection.expiredPasswordNewLabel") }}
          </Label>
          <PasswordInput id="expired-new-password" v-model="newPassword" autofocus :placeholder="t('connection.expiredPasswordNewPlaceholder')" :disabled="submitting" @keydown.enter.prevent="submit" />
        </div>

        <div class="space-y-1.5">
          <Label for="expired-confirm-password" class="text-xs font-medium text-foreground">
            {{ t("connection.expiredPasswordConfirmLabel") }}
          </Label>
          <PasswordInput id="expired-confirm-password" v-model="confirmPassword" :placeholder="t('connection.expiredPasswordConfirmPlaceholder')" :disabled="submitting" @keydown.enter.prevent="submit" />
        </div>

        <label class="flex cursor-pointer items-center gap-2 pt-0.5 text-sm text-foreground">
          <input v-model="updateSavedPassword" type="checkbox" class="h-4 w-4 rounded border-border accent-primary" :disabled="submitting" />
          <span>{{ t("connection.expiredPasswordUpdateSaved") }}</span>
        </label>

        <p v-if="errorText" role="alert" class="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive break-words">
          {{ errorText }}
        </p>
      </div>

      <DialogFooter>
        <Button variant="outline" :disabled="submitting" @click="cancel">
          {{ t("connection.promptPasswordCancel") }}
        </Button>
        <Button :disabled="submitting" @click="submit">
          {{ submitting ? t("connection.expiredPasswordSubmitting") : t("connection.expiredPasswordSubmit") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
