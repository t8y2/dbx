import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToast } from "@/composables/useToast";
import { connectSidebarConnections } from "@/lib/sidebar/sidebarConnectionConnect";
import { disconnectSidebarConnections } from "@/lib/sidebar/sidebarConnectionDisconnect";

function deferred() {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { done, finish };
}

const { persistentMessages, dismissToast } = useToast();

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  persistentMessages.value = [];
});

describe.each([connectSidebarConnections, disconnectSidebarConnections])("sidebar batch progress", (run) => {
  it("counts each settled operation and keeps failures in request order", async () => {
    const gates = [deferred(), deferred(), deferred()];
    const task = run(["0", "1", "2"], async (id) => {
      await gates[Number(id)]!.done;
      if (id !== "1") throw new Error("failed-" + id);
    });
    expect(persistentMessages.value).toHaveLength(0);
    gates[2]!.finish();
    await vi.advanceTimersByTimeAsync(300);
    expect(persistentMessages.value).toHaveLength(1);
    const entry = persistentMessages.value[0]!;
    expect(entry.loading).toBe(true);
    expect(entry.message).toMatch(/1\s*\/\s*3/);
    expect(entry.message).not.toContain("failed-2");
    gates[1]!.finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(entry.message).toMatch(/2\s*\/\s*3/);
    gates[0]!.finish();
    const result = await task;
    expect(result).toMatchObject({ succeeded: 1, failed: 2 });
    expect((result.firstError as Error).message).toBe("failed-0");
    expect(persistentMessages.value).toHaveLength(0);
  });

  it("keeps concurrent jobs isolated and respects dismissal", async () => {
    const a = deferred();
    const b = deferred();
    const first = run(["1", "2"], () => a.done);
    const second = run(["3", "4"], () => b.done);
    await vi.advanceTimersByTimeAsync(300);
    expect(persistentMessages.value).toHaveLength(2);
    const [one, two] = persistentMessages.value;
    dismissToast(one!.id);
    a.finish();
    await first;
    expect(persistentMessages.value.map((entry) => entry.id)).toEqual([two!.id]);
    b.finish();
    await second;
    expect(persistentMessages.value).toHaveLength(0);
  });

  it("keeps fast and single actions quiet", async () => {
    const a = deferred();
    const single = run(["1"], () => a.done);
    await run(["2", "3"], async () => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(persistentMessages.value).toHaveLength(0);
    a.finish();
    await single;
  });
});

it("includes synchronous failures without abandoning later connections", async () => {
  const gate = deferred();
  const action = vi.fn((id: string) => {
    if (id === "failed") throw new Error("unavailable");
    return gate.done;
  });
  const task = disconnectSidebarConnections(["failed", "later"], action);
  await vi.advanceTimersByTimeAsync(300);
  expect(action).toHaveBeenCalledTimes(2);
  expect(persistentMessages.value[0]?.message).toMatch(/1\s*\/\s*2/);
  gate.finish();
  const result = await task;
  expect(result.failures.map((failure) => failure.connectionId)).toEqual(["failed"]);
  expect(persistentMessages.value).toHaveLength(0);
});
