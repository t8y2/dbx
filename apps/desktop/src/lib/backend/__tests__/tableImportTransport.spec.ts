import { afterEach, expect, it, vi } from "vitest";
import { cancelTableImport } from "../http";

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("returns the Web cancel acknowledgement as %s", async (cancelled) => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ cancelled }));
  vi.stubGlobal("fetch", fetchMock);

  await expect(cancelTableImport("import-1")).resolves.toBe(cancelled);
  expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/import/cancel"), expect.objectContaining({ method: "POST", body: JSON.stringify({ importId: "import-1" }) }));
});
