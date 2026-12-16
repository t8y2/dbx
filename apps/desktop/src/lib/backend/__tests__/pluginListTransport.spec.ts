import { afterEach, describe, expect, it, vi } from "vitest";
import { listPlugins, uninstallPlugin } from "../http";

const emptyList = () => new Response("[]");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("web plugin list transport", () => {
  it("shares concurrent reads and sends a new request after they finish", async () => {
    const fetch = vi.fn().mockImplementation(async () => emptyList());
    vi.stubGlobal("fetch", fetch);

    await expect(Promise.all([listPlugins(), listPlugins(), listPlugins()])).resolves.toEqual([[], [], []]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await listPlugins();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("aborts a stalled response and allows the next read to retry", async () => {
    vi.useFakeTimers();
    const payload = new ReadableStream();
    const fetch = vi
      .fn()
      .mockImplementationOnce(async (_, { signal }: RequestInit) => {
        signal!.addEventListener("abort", () => rejectBody(new Error("aborted")), { once: true });
        let rejectBody!: (reason: Error) => void;
        return { ok: true, body: payload, json: () => new Promise((_, reject) => (rejectBody = reject)) };
      })
      .mockImplementation(async () => emptyList());
    vi.stubGlobal("fetch", fetch);

    const firstRead = expect(listPlugins()).rejects.toThrow("Plugin list request timed out");
    const secondRead = expect(listPlugins()).rejects.toThrow("Plugin list request timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await Promise.all([firstRead, secondRead]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(listPlugins()).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("starts a fresh read after uninstall even when an older read is pending", async () => {
    let finishOldRead!: (response: Response) => void;
    let finishNewRead!: (response: Response) => void;
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (finishOldRead = resolve)))
      .mockImplementationOnce(async () => emptyList())
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (finishNewRead = resolve)));
    vi.stubGlobal("fetch", fetch);

    const oldRead = listPlugins();
    await uninstallPlugin("demo");
    const newRead = listPlugins();
    finishOldRead(emptyList());
    await oldRead;
    expect(listPlugins()).toBe(newRead);
    finishNewRead(emptyList());
    await newRead;
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
