<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import PasswordInput from "@/components/ui/PasswordInput.vue";
import type { LinkedServerForm, LinkedServerOtherLogins } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import SqlServerFormRow from "./SqlServerFormRow.vue";

/** How logins without a mapping of their own connect. */
const form = defineModel<LinkedServerForm>({ required: true });
defineProps<{ passwordPlaceholder?: string }>();

const { t } = useI18n();
const choices: LinkedServerOtherLogins[] = ["not_made", "no_context", "current_login", "specified"];
</script>

<template>
  <div class="space-y-2 border-t pt-3" role="radiogroup" :aria-label="t('tree.linkedServer.otherLogins')">
    <p class="font-medium">{{ t("tree.linkedServer.otherLogins") }}</p>
    <label v-for="choice in choices" :key="choice" class="flex items-center gap-2">
      <input v-model="form.otherLogins" type="radio" name="linked-server-other-logins" :value="choice" class="h-3.5 w-3.5 shrink-0 accent-primary" />
      {{ t(`tree.linkedServer.other.${choice}`) }}
    </label>
  </div>
  <SqlServerFormRow :label="t('tree.linkedServer.remoteLogin')" for="linked-server-remote-login">
    <Input id="linked-server-remote-login" v-model="form.remoteLogin" class="w-full" data-field="remoteLogin" :disabled="form.otherLogins !== 'specified'" />
  </SqlServerFormRow>
  <SqlServerFormRow :label="t('tree.linkedServer.withPassword')" for="linked-server-remote-password">
    <PasswordInput id="linked-server-remote-password" v-model="form.remotePassword" input-class="w-full" data-field="remotePassword" autocomplete="new-password" :placeholder="passwordPlaceholder" :disabled="form.otherLogins !== 'specified'" />
  </SqlServerFormRow>
</template>
