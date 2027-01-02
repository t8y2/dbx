import { expect, it, vi } from "vitest";
import { aiStream as desktop } from "../tauri";
import { aiStream as web } from "../http";
const stubs = vi.hoisted(() => ({ listen: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: stubs.listen }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<typeof import("@tauri-apps/api/core")>()), invoke: stubs.invoke }));
const request = {} as Parameters<typeof desktop>[1];

it("drops the listener and never invokes the provider when cancelled during Tauri setup", async () => {
  const controller = new AbortController();
  const unlisten = vi.fn();
  stubs.listen.mockResolvedValueOnce(unlisten);
  const running = desktop("session", request, vi.fn(), controller.signal);
  controller.abort();
  await running;
  expect(stubs.listen).toHaveBeenCalledOnce();
  expect(unlisten).toHaveBeenCalledOnce();
  expect(stubs.invoke).not.toHaveBeenCalled();
});

it("forwards cancellation to an establishing HTTP stream and skips previously aborted requests", async () => {
  const controller = new AbortController();
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })));
  vi.stubGlobal("fetch", fetch);
  try {
    const running = web("session", request, vi.fn(), controller.signal);
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal);
    controller.abort();
    await expect(running).rejects.toThrow("aborted");
    await web("session", request, vi.fn(), controller.signal);
    expect(fetch).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
