<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { mysqlLimitKeys, validMysqlLimit, type MysqlResourceLimits } from "@/lib/database/databaseUserAdmin";

const limits = defineModel<MysqlResourceLimits>({ required: true });
const { t } = useI18n();
</script>

<template>
  <div class="grid gap-3">
    <label v-for="key in mysqlLimitKeys" :key="key" class="flex items-center justify-between gap-3 text-sm">
      {{ t(`userAdmin.${key}`) }}
      <Input v-model="limits[key]" :name="key" inputmode="numeric" class="w-32" :aria-invalid="!validMysqlLimit(limits[key])" />
    </label>
    <p class="text-xs text-muted-foreground">{{ t("userAdmin.limitHint") }}</p>
    <p v-if="mysqlLimitKeys.some((key) => !validMysqlLimit(limits[key]))" class="text-xs text-destructive">{{ t("userAdmin.invalidLimit") }}</p>
  </div>
</template>
