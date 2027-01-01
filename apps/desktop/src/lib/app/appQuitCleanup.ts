export interface DisconnectConnectionsBeforeQuitOptions {
  enabled: boolean;
  connectionIds: Iterable<string>;
  disconnect: (connectionId: string) => Promise<unknown>;
  timeoutMs?: number;
}

export const DEFAULT_QUIT_DISCONNECT_TIMEOUT_MS = 3_000;

/**
 * Best-effort disconnect of all active connections before app exit (#15975).
 * Runs in parallel with per-connection error isolation and a bounded timeout
 * so a slow or unreachable server never blocks quitting the application.
 */
export async function disconnectConnectionsBeforeQuit(options: DisconnectConnectionsBeforeQuitOptions): Promise<void> {
  if (!options.enabled) return;
  const ids = [...new Set(options.connectionIds)].filter((id) => id.trim().length > 0);
  if (ids.length === 0) return;

  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_QUIT_DISCONNECT_TIMEOUT_MS);
  const allDisconnected = Promise.allSettled(
    ids.map(async (id) => {
      try {
        await options.disconnect(id);
      } catch {
        // Best-effort cleanup during quit must never abort application exit.
      }
    }),
  );

  if (timeoutMs === 0) {
    await allDisconnected;
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      allDisconnected,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
