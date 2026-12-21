// DBX_RESULT_ROWS=100000 pnpm exec vitest run --pool=forks --execArgv=--expose-gc packages/app-tests/queryResultLifecycle.test.ts
import { strict as assert } from "node:assert";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { test, vi } from "vitest";
import { useQueryStore } from "@/stores/queryStore";
import { getResultCacheDiagnostics } from "@/lib/tabs/tabResultCache";
import type { QueryResult } from "@/types/database";

function fixture(rowCount: number): QueryResult {
  const columns = Array.from({ length: 20 }, (_, i) => "field" + i);
  return { columns, rows: Array.from({ length: rowCount }, (_, i) => columns.map((_, j) => (j % 2 ? "value-" + i + "-" + j : i + j))), affected_rows: rowCount, execution_time_ms: 1 };
}

test(
  "result lifecycle through run eviction, recovery, archive import and release",
  async () => {
    const n = Number(process.env.DBX_RESULT_ROWS ?? 30);
    const cache = new Map<string, string>();
    const pinia = createPinia();
    setActivePinia(pinia);
    // Keep the production serializers, request body and cache queue. Only the HTTP transport is in memory.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/query/close-client-session") return Response.json(true);
      if (url.pathname !== "/api/tab-runtime-cache") return new Response("null", { status: 404 });
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        cache.set(body.key, body.payloadBase64);
        return Response.json(true);
      }
      const key = url.searchParams.get("key") ?? "";
      if (init?.method === "DELETE") return Response.json(cache.delete(key));
      return Response.json({ payloadBase64: cache.get(key) });
    });
    try {
      const store = useQueryStore();
      const id = store.createTab("conn", "db");
      const tab = store.tabs.find((t) => t.id === id)!;
      let started = performance.now();
      let previous = getResultCacheDiagnostics();
      const checkpoint = async (stage: string) => {
        await nextTurn();
        const elapsedMs = performance.now() - started;
        const current = getResultCacheDiagnostics();
        if (process.env.DBX_RESULT_ROWS) {
          global.gc?.();
          const { heapUsed, arrayBuffers } = process.memoryUsage();
          console.log(
            "RESULT_STAGE",
            stage,
            JSON.stringify({
              rows: n,
              ms: Math.round(elapsedMs),
              heapMiB: Math.round(heapUsed / 1048576),
              buffersMiB: Math.round(arrayBuffers / 1048576),
              writes: current.serializationCount - previous.serializationCount,
              encodedBytes: current.serializedBytes - previous.serializedBytes,
              peakRSSKiB: process.resourceUsage().maxRSS,
            }),
          );
        }
        previous = current;
        started = performance.now();
      };
      await checkpoint("start");
      store.updateTabPageResult(id, "query", fixture(n));
      if (!tab.resultAutoSave) store.toggleResultAutoSave(id);
      const first = tab.activeResultRunId!;
      assert.ok(first);
      await checkpoint("capture");
      store.sortTabResultLocally(id, "field0", 0, "desc");
      await checkpoint("sort");
      assert.equal(tab.result?.rows[0][0], n - 1);
      store.renameResultRun(id, first, "Sorted");
      await checkpoint("rename");
      store.toggleResultRunPinned(id, first);
      await checkpoint("pin");
      tab.resultRuns!.push({ id: "next", title: "Next", sql: "select 1", createdAt: 2, sequence: 2, result: fixture(1) });
      assert.equal(await store.setActiveResultRun(id, "next"), true);
      await checkpoint("evict");
      assert.equal(tab.resultRuns![0].result, undefined);
      assert.equal(tab.resultRuns![0].resultCacheState, "disk");
      assert.equal(await store.setActiveResultRun(id, first), true);
      await checkpoint("restore");
      assert.equal(tab.result?.rows[0][0], n - 1);
      assert.equal(tab.resultRuns![0].title, "Sorted");
      assert.equal(tab.resultRuns![0].pinned, true);
      const originalEntries = new Map(cache);
      let bytes = await store.exportResultArchive(id);
      assert.ok(bytes);
      await checkpoint("archive");
      const imported = await store.importResultArchive(bytes);
      bytes = undefined;
      assert.ok(imported);
      await checkpoint("import");
      store.sortTabResultLocally(imported, "field0", 0, null);
      await checkpoint("clear-sort");
      const restored = store.tabs.find((t) => t.id === imported)!;
      assert.equal(restored.result?.rows.length, n);
      assert.equal(restored.result?.rows[0][0], 0);
      assert.equal(restored.result?.rows[n - 1][0], n - 1);
      for (const key of [imported, id]) {
        await store.clearQueryResults(key);
        store.closeTab(key, { force: true, skipHistory: true });
        if (key === imported) {
          await nextTurn();
          for (const [sourceKey, value] of originalEntries) assert.ok(cache.get(sourceKey) === value, "closing an imported tab must leave the original cache intact");
          originalEntries.clear();
        }
      }
      await checkpoint("close");
      assert.equal(cache.size, 0);
      assert.equal(
        store.tabs.some((t) => t.id === id || t.id === imported),
        false,
      );
    } finally {
      vi.unstubAllGlobals();
      disposePinia(pinia);
      setActivePinia(undefined);
    }
  },
  process.env.DBX_RESULT_ROWS ? 120000 : 10000,
);
