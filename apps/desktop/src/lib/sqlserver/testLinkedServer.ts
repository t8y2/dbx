import type { useI18n } from "vue-i18n";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { sqlServerErrorText } from "./executeSqlServerCreate";

export interface LinkedServerTestResult {
  ok: boolean;
  message: string;
}

/** Never rejects: a linked server that cannot be reached is a result, too. */
export async function testLinkedServer(t: ReturnType<typeof useI18n>["t"], connectionId: string, name: string): Promise<LinkedServerTestResult> {
  try {
    if ((await api.testSqlServerLinkedServer(connectionId, name)) === "connected") return { ok: true, message: t("tree.linkedServer.testSucceeded", { name }) };
    return { ok: false, message: t("tree.linkedServer.testTimedOut", { name }) };
  } catch (cause) {
    return { ok: false, message: t("tree.linkedServer.testFailed", { name, error: sqlServerErrorText(translateBackendError(t, cause)) }) };
  }
}
