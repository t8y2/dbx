import { createPinia, setActivePinia } from "pinia";
import { effectScope, ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { useQuickOpen } from "@/composables/useQuickOpen";
import * as api from "@/lib/backend/api";
import { useConnectionPasswordPromptStore } from "@/stores/connectionPasswordPromptStore";
import { useConnectionStore } from "@/stores/connectionStore";

afterEach(() => vi.restoreAllMocks());

it("keeps the Quick Open index and completion cache when the user dismisses a rebuild login", async () => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  const id = "db";
  store.connections = [{ id, name: "db", db_type: "mysql", host: "localhost", port: 3306, database: "app", username: "test", password: "", save_password: false }];
  vi.spyOn(api, "sessionCredentialStatus").mockResolvedValue(false);
  const remove = vi.spyOn(api, "deleteSchemaCachePrefix").mockResolvedValue(undefined);
  const prompt = vi.spyOn(useConnectionPasswordPromptStore(), "requestPassword").mockResolvedValue(null);
  const revision = store.completionCacheRevision(id);
  const scope = effectScope();
  try {
    const quickOpen = scope.run(() => useQuickOpen({ enabled: ref(false) }))!;
    const previous = { connectionId: id, state: "ready" as const, itemCount: 3 };
    quickOpen.metadataIndexStatuses.value[id] = previous;
    await expect(quickOpen.rebuildMetadataIndex(id)).resolves.toBe(false);
    expect(quickOpen.metadataIndexStatuses.value[id]).toEqual(previous);
    expect(store.completionCacheRevision(id)).toBe(revision);
    expect(remove).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledOnce();
  } finally {
    scope.stop();
  }
});
