// Measures expanding a MySQL connection whose server reports tens of thousands of
// databases (the ProxySQL case) in the real sidebar, over CDP in headless Chrome.
// Prerequisites: a running dbx-web backend (DBX_DISABLE_PASSWORD=1) and the web
// frontend (`pnpm dev:web`), plus a saved connection to such a server. Usage:
//   node scripts/bench/sidebar-huge-databases.mjs --connection=<id> [--url=http://localhost:5173/] [--runs=2] [--top=25] [--search=<database>]
// Run 1 starts from an empty schema cache (cold); later runs reuse the persisted
// tree cache the first run wrote (warm). Prints time-to-first-database-row, time
// until the main thread settles, long tasks and the top self-time functions.
// `--search` then types that database name into the sidebar search and times
// until its row shows up (it should lie beyond the first sidebar page).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const options = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => {
      const [key, value = "true"] = arg.slice(2).split("=", 2);
      return [key, value];
    }),
);
const connectionId = options.connection;
if (!connectionId) throw new Error("--connection=<saved connection id> is required");
const appUrl = options.url ?? "http://localhost:5173/";
const apiBase = options["api-base"] ?? "http://localhost:4224/api";
const runs = Number.parseInt(options.runs ?? "2", 10);
const top = Number.parseInt(options.top ?? "25", 10);
const rowText = options["row-text"] ?? "tenant_";
const searchName = options.search;
const chromePath = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const userDataDir = mkdtempSync(path.join(os.tmpdir(), "dbx-bench-sidebar-"));
const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=9334", `--user-data-dir=${userDataDir}`, "--no-first-run", "--window-size=1400,900", "--enable-precise-memory-info", "about:blank"], { stdio: "ignore" });

async function pageSocketUrl() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const targets = await (await fetch("http://127.0.0.1:9334/json")).json();
      const target = targets.find((item) => item.type === "page");
      if (target) return target.webSocketDebuggerUrl;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chrome did not start");
}

const socket = new WebSocket(await pageSocketUrl());
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
let nextId = 1;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result);
  }
});
const requests = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.method === "Network.requestWillBeSent") {
    const { requestId, request, timestamp } = message.params;
    if (request.url.includes("/api/")) requests.set(requestId, { url: request.url.replace(/^.*\/api\//, "").slice(0, 80), method: request.method, start: timestamp, sentBytes: request.postData?.length ?? 0 });
  } else if (message.method === "Network.loadingFinished" && requests.has(message.params.requestId)) {
    Object.assign(requests.get(message.params.requestId), { end: message.params.timestamp, bytes: message.params.encodedDataLength });
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return true;
    await sleep(50);
  }
  return false;
}

function selfTimes(profile) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map();
  profile.samples.forEach((id, index) => {
    const frame = byId.get(id).callFrame;
    const key = `${frame.functionName || "(anonymous)"} ${frame.url.split("/").slice(-2).join("/").replace(/\?.*$/, "")}:${frame.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1000);
  });
  return [...self.entries()].sort((a, b) => b[1] - a[1]);
}

const toggleSelector = JSON.stringify(`[data-node-id="${connectionId}"] button`);
const rowProbe = `[...document.querySelectorAll("[data-node-id]")].some((el) => el.textContent.includes(${JSON.stringify(rowText)}))`;

async function clearSchemaCache() {
  // The tree cache and Quick Open's offline metadata both hold the database list.
  for (const prefix of [`${connectionId}:`, `dbx:quick-open-metadata-v1:${connectionId}:`]) {
    const response = await fetch(`${apiBase}/schema/cache-prefix?prefix=${encodeURIComponent(prefix)}`, { method: "DELETE" });
    if (!response.ok) console.warn(`schema cache clear returned ${response.status}: ${await response.text()}`);
  }
}

try {
  await send("Page.enable");
  await send("Profiler.enable");
  await send("Profiler.setSamplingInterval", { interval: 500 });
  await send("Network.enable");
  for (let run = 1; run <= runs; run++) {
    if (run === 1) await clearSchemaCache();
    await send("Page.navigate", { url: appUrl });
    if (!(await waitFor(`!!document.querySelector(${toggleSelector})`, 60_000))) throw new Error(`connection row ${connectionId} not found`);
    await sleep(1500);
    await evaluate(`(() => { window.__benchLongTasks = []; new PerformanceObserver((list) => { for (const entry of list.getEntries()) window.__benchLongTasks.push(Math.round(entry.duration)); }).observe({ entryTypes: ["longtask"] }); })()`);
    const heapBefore = await evaluate("performance.memory.usedJSHeapSize");
    requests.clear();
    await send("Profiler.start");
    const started = performance.now();
    await evaluate(`document.querySelector(${toggleSelector}).click()`);
    const visible = await waitFor(rowProbe, 300_000);
    const firstRowMs = performance.now() - started;
    // Settled = two consecutive 500 ms windows without a new long task.
    let quietWindows = 0;
    let seen = -1;
    while (quietWindows < 2) {
      await sleep(500);
      const count = await evaluate("window.__benchLongTasks.length");
      quietWindows = count === seen ? quietWindows + 1 : 0;
      seen = count;
    }
    const settledMs = performance.now() - started - 1000;
    const { profile } = await send("Profiler.stop");
    const longTasks = await evaluate("window.__benchLongTasks");
    const heapAfter = await evaluate("performance.memory.usedJSHeapSize");
    const label = run === 1 ? "cold (no schema cache)" : "warm (persisted tree cache)";
    console.log(`\n=== run ${run}: ${label}`);
    console.log(
      JSON.stringify({
        firstDatabaseRowMs: visible ? Math.round(firstRowMs) : null,
        settledMs: Math.round(settledMs),
        longTaskCount: longTasks.length,
        longTaskTotalMs: longTasks.reduce((sum, value) => sum + value, 0),
        longestTaskMs: Math.max(0, ...longTasks),
        heapDeltaMb: Math.round((heapAfter - heapBefore) / 1e6),
      }),
    );
    if (options.profile) writeFileSync(`${options.profile}-run${run}.cpuprofile`, JSON.stringify(profile));
    for (const [name, ms] of selfTimes(profile).slice(0, top)) console.log(`  ${ms.toFixed(0).padStart(7)} ms  ${name}`);
    const apiCalls = [...requests.values()].sort((a, b) => a.start - b.start);
    const origin = apiCalls[0]?.start ?? 0;
    for (const call of apiCalls) {
      const from = ((call.start - origin) * 1000).toFixed(0).padStart(6);
      const duration = call.end ? ((call.end - call.start) * 1000).toFixed(0).padStart(6) : "  open";
      console.log(`  api +${from} ms ${duration} ms  ${call.method} ${call.url}  sent=${call.sentBytes}B recv=${call.bytes ?? "?"}B`);
    }
    if (searchName && run === runs) {
      requests.clear();
      const searchStarted = performance.now();
      await send("Profiler.start");
      await evaluate(`document.querySelector('input[autocapitalize="off"][autocorrect="off"]').focus()`);
      await send("Input.insertText", { text: searchName });
      const exactRow = `[...document.querySelectorAll("[data-node-id]")].some((el) => el.textContent.includes(${JSON.stringify(searchName)}))`;
      const found = await waitFor(exactRow, 60_000);
      console.log(`\n=== search "${searchName}": ${found ? `row visible after ${Math.round(performance.now() - searchStarted)} ms` : "row NOT found within 60 s"}`);
      const { profile: searchProfile } = await send("Profiler.stop");
      if (options.profile) writeFileSync(`${options.profile}-search.cpuprofile`, JSON.stringify(searchProfile));
      for (const [name, ms] of selfTimes(searchProfile).slice(0, top)) console.log(`  ${ms.toFixed(0).padStart(7)} ms  ${name}`);
      await sleep(3000);
      const searchCalls = [...requests.values()];
      const byRoute = Object.entries(Object.groupBy(searchCalls, (call) => call.url.split("?")[0])).map(([route, calls]) => `${route} x${calls.length}`);
      console.log(`  api calls during search (+3 s): ${searchCalls.length} ${byRoute.join(", ")}`);
    }
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  chrome.kill();
  await new Promise((resolve) => chrome.once("exit", resolve));
  rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(process.exitCode ?? 0);
}
