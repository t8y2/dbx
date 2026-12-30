import { shallowRef } from "vue";
interface LiveOperation {
  id: number;
  label: () => string;
  cancel?: () => Promise<void>;
  cancellable?: () => boolean;
}
let sequence = 0;
export const liveOperations = shallowRef<LiveOperation[]>([]);
// Short-lived UI handles only. Neither closures nor connection data are persisted.
export function beginLiveOperation(operation: Omit<LiveOperation, "id">) {
  const current = { ...operation, id: ++sequence };
  liveOperations.value = [current, ...liveOperations.value];
  return () => {
    liveOperations.value = liveOperations.value.filter((item) => item !== current);
  };
}
export async function withLiveOperation<T>(operation: Omit<LiveOperation, "id">, run: () => Promise<T>): Promise<T> {
  const stop = beginLiveOperation(operation);
  try {
    return await run();
  } finally {
    stop();
  }
}

export function withBatchDropProgress<T>(title: (count: number) => string, progress: { value: { completed: number; total: number } }, run: () => Promise<T>) {
  return withLiveOperation(
    {
      label: () => {
        const { completed, total } = progress.value;
        return title(total) + " · " + completed + "/" + total;
      },
    },
    run,
  );
}

// Registration is async. A page can unmount before the listener arrives, or
// while the backend is still reporting progress for its last queued operation.
export function createLiveProgressListener() {
  let mounted = true;
  let operations = 0;
  let unlisten: (() => void) | undefined;
  function disposeIfIdle() {
    if (mounted || operations || !unlisten) return;
    const stop = unlisten;
    unlisten = undefined;
    stop();
  }
  return {
    attach(stop: () => void) {
      unlisten = stop;
      disposeIfIdle();
    },
    retain() {
      operations++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        operations--;
        disposeIfIdle();
      };
    },
    detach() {
      mounted = false;
      disposeIfIdle();
    },
  };
}
