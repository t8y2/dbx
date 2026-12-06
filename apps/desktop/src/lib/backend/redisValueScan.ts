import type { RedisScanResult } from "./tauri";

export interface RedisValueScanProgress {
  checked: number;
  matched: number;
}

export interface RedisValueScanControls {
  signal: AbortSignal;
  onProgress: (progress: RedisValueScanProgress) => void;
}

export type RedisValueScanUpdate = ({ status: "running" } & RedisValueScanProgress) | { status: "finished"; page: RedisScanResult } | { status: "failed"; error: string };

interface RedisValueScanTransport {
  start: () => Promise<string>;
  next: (scanId: string) => Promise<RedisValueScanUpdate>;
  cancel: (scanId: string) => Promise<void>;
}

export async function runRedisValueScan(controls: RedisValueScanControls, transport: RedisValueScanTransport): Promise<RedisScanResult> {
  const scanId = await transport.start();
  const { signal, onProgress } = controls;
  const cancel = () => void transport.cancel(scanId).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  // The UI can stop while the backend is still returning the job ID.
  if (signal.aborted) cancel();

  let finished = false;
  try {
    while (true) {
      const update = await transport.next(scanId);
      if (update.status === "running") {
        onProgress({ checked: update.checked, matched: update.matched });
        continue;
      }
      finished = true;
      if (update.status === "failed") throw new Error(update.error);
      return update.page;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!finished) cancel();
  }
}
