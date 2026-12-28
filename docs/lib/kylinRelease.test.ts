import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { kylinDownload, kylinVersions } from "./kylinRelease";

afterEach(() => { vi.unstubAllGlobals(); });

function envelope(arch: string, version: string) {
  return Response.json({ manifest: JSON.stringify({ package: "dbx-kylin", format: "dbx-kylin-v1", arch, version }) });
}

test("Kylin downloads use their own immutable version and optional Debian revision", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    const arch = url.endsWith("latest-arm64.json") ? "arm64" : "amd64";
    return envelope(arch, "0.6.80-2");
  });
  const versions = await kylinVersions();
  assert.deepEqual(versions, { amd64: "0.6.80-2", arm64: "0.6.80-2" });
  assert.equal(kylinDownload("arm64", versions.arm64), "https://github.com/t8y2/dbx/releases/download/kylin-v0.6.80-2/dbx-kylin_0.6.80-2_arm64.deb");
});

test("missing, malformed or mismatched feeds never offer a speculative download", async () => {
  vi.stubGlobal("fetch", async (url: string) => url.endsWith("latest-arm64.json")
    ? new Response("", { status: 404 }) : envelope("arm64", "0.6.81"));
  assert.deepEqual(await kylinVersions(), {});
  vi.stubGlobal("fetch", async (url: string) => url.endsWith("latest-arm64.json")
    ? envelope("arm64", "0.6.81") : Response.json({ manifest: "bad json" }));
  assert.deepEqual(await kylinVersions(), { arm64: "0.6.81" });
  assert.equal(kylinDownload("amd64", "../latest"), null);
  assert.equal(kylinDownload("amd64", undefined), null);
});
