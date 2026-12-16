import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

export const CANCEL_QUERY_TIMEOUT_MS = 10_000;

export async function withCancelQueryTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Cancel request timed out after 10s.")), CANCEL_QUERY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function mysqlDisconnectToken(error: unknown): string | undefined {
  return /MYSQL_DISCONNECT_REQUIRED:(\d+)/.exec(String(error))?.[1];
}

// Only the transport is time-limited. The statement can finish or be replaced
// while the native dialog is open, so check ownership on both sides of it.
export async function confirmMysqlDisconnect(executionId: string, token: string, isCurrent: () => boolean, t: (key: string) => string): Promise<boolean | undefined> {
  if (!isCurrent()) return;
  const message = t("connection.mysqlDisconnectWarning");
  const confirmed = isTauriRuntime() ? await import("@tauri-apps/plugin-dialog").then(({ ask }) => ask(message, { kind: "warning", okLabel: t("connection.mysqlDisconnect"), cancelLabel: t("connection.mysqlKeepWaiting") })) : window.confirm(message);
  if (!confirmed || !isCurrent()) return;
  return withCancelQueryTimeout(api.cancelQuery(executionId, token));
}
