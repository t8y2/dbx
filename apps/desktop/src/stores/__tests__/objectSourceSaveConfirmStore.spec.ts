import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useObjectSourceSaveConfirmStore } from "../objectSourceSaveConfirmStore";

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("objectSourceSaveConfirmStore", () => {
  it("resolves true without prompting when nothing changed", async () => {
    const store = useObjectSourceSaveConfirmStore();
    const confirmed = await store.requestConfirmation({ targetLabel: "APP.P", baseline: "a", current: "a" });
    expect(confirmed).toBe(true);
    expect(store.pending).toBeUndefined();
  });

  it("parks a changed source for confirmation and settles on confirm", async () => {
    const store = useObjectSourceSaveConfirmStore();
    const decision = store.requestConfirmation({ targetLabel: "APP.P", baseline: "a", current: "b" });
    expect(store.pending?.targetLabel).toBe("APP.P");
    store.confirm();
    await expect(decision).resolves.toBe(true);
    expect(store.pending).toBeUndefined();
  });

  it("resolves false when cancelled", async () => {
    const store = useObjectSourceSaveConfirmStore();
    const decision = store.requestConfirmation({ targetLabel: "APP.P", baseline: "a", current: "b" });
    store.cancel();
    await expect(decision).resolves.toBe(false);
  });

  it("queues a second save and prompts it only after the first settles", async () => {
    const store = useObjectSourceSaveConfirmStore();
    const first = store.requestConfirmation({ targetLabel: "APP.A", baseline: "a", current: "b" });
    const second = store.requestConfirmation({ targetLabel: "APP.B", baseline: "c", current: "d" });
    expect(store.pending?.targetLabel).toBe("APP.A");
    store.confirm();
    await expect(first).resolves.toBe(true);
    expect(store.pending?.targetLabel).toBe("APP.B");
    store.cancel();
    await expect(second).resolves.toBe(false);
  });

  it("rejects every queued save on cancelAll", async () => {
    const store = useObjectSourceSaveConfirmStore();
    const first = store.requestConfirmation({ targetLabel: "APP.A", baseline: "a", current: "b" });
    const second = store.requestConfirmation({ targetLabel: "APP.B", baseline: "c", current: "d" });
    store.cancelAll();
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    expect(store.pending).toBeUndefined();
  });
});
