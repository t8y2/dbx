import { afterEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it("sends the same binary key and TTL to the desktop and Web transfer commands", async () => {
  const { redisTransferKeys: desktop } = await import("@/lib/backend/tauri");
  const { redisTransferKeys: web } = await import("@/lib/backend/http");
  const action = { kind: "restore", payload: "AP8=", ttl_ms: 789, replace: false } as const;
  const keyRaws = ["/wA="];
  const data = { connectionId: "redis", db: 3, keyRaws, action };
  const response = [{ status: "applied" }];
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(response));
  vi.stubGlobal("fetch", fetch);
  invoke.mockResolvedValue(response);
  await expect(desktop("redis", 3, keyRaws, action)).resolves.toEqual(response);
  expect(invoke).toHaveBeenCalledWith("redis_transfer_keys", data);
  await expect(web("redis", 3, keyRaws, action)).resolves.toEqual(response);
  expect(fetch.mock.calls[0][0]).toContain("/api/redis/transfer-keys");
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual(data);
});
