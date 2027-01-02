import { strict as assert } from "node:assert";
import { test } from "vitest";
import { PluginHostBridge } from "../../apps/desktop/src/lib/plugins/pluginHostBridge.ts";
import type { InstalledPlugin, PluginWorkbenchContribution } from "../../apps/desktop/src/types/database.ts";

/**
 * A folder binary write is either a whole-file replace (no `offset`, no
 * `finish`) or one chunk of a staged upload (`offset` plus a boolean `finish`).
 * The backend decides which one it is from the presence of `offset`, so a
 * malformed request that the bridge silently normalises would reach Rust as a
 * whole-file replacement — the chunk would overwrite the destination even with
 * `finish: false`. These tests pin the bridge's rejection of every shape that
 * is neither, and prove the host is never called for them.
 */

const plugin = {
  manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions: [], drivers: [], contributions: [] },
  compatibility: { compatible: true },
} as InstalledPlugin;

const workbench = { type: "workbench", id: "sample.main", label: "Sample" } as PluginWorkbenchContribution;

interface WriteOptions {
  create?: boolean;
  offset?: number;
  finish?: boolean;
}

/** Builds a bridge whose folder writer records what actually reached the host. */
function harness() {
  const messages: Record<string, unknown>[] = [];
  const writes: WriteOptions[] = [];
  const target = { postMessage: (message: unknown) => messages.push(message as Record<string, unknown>) } as unknown as Window;
  const bridge = new PluginHostBridge(plugin, workbench, {}, () => target, {
    invoke: async () => undefined,
    notify: async () => undefined,
    sendBinary: async () => undefined,
    readAsset: async () => ({ dataBase64: "", contentType: "" }),
    folderWriteBinary: async (_pluginId, _handleId, _path, _data, options?: WriteOptions) => {
      writes.push(options ?? {});
    },
  });
  return { bridge, target, messages, writes };
}

function sendFolderWrite(bridge: PluginHostBridge, target: Window, params: Record<string, unknown>): void {
  bridge.handleWindowMessage({
    source: target,
    data: { source: "dbx-plugin", version: 1, type: "request", id: "1", method: "host.folderWriteBinary", params },
  } as MessageEvent);
}

/** Waits for the bridge's single response and returns it. */
async function response(messages: Record<string, unknown>[]): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const reply = messages.find((message) => message.type === "response");
    if (reply) return reply;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the bridge never answered the folder write");
}

const base = { folderHandleId: "f1", relativePath: "export.png", dataBase64: "AA==" };

test("a negative offset is rejected and never reaches the host", async () => {
  const { bridge, target, messages, writes } = harness();
  sendFolderWrite(bridge, target, { ...base, create: true, offset: -1, finish: false });

  const reply = await response(messages);
  assert.equal(reply.error, "Chunked folder writes need a nonnegative integer offset");
  assert.equal(writes.length, 0, "a malformed request must not touch the destination");
});

test("a fractional or unsafe offset is rejected", async () => {
  for (const offset of [1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { bridge, target, messages, writes } = harness();
    sendFolderWrite(bridge, target, { ...base, offset, finish: false });

    const reply = await response(messages);
    assert.equal(reply.error, "Chunked folder writes need a nonnegative integer offset", `offset ${String(offset)} must be refused`);
    assert.equal(writes.length, 0);
  }
});

test("an offset without a finish flag is rejected", async () => {
  const { bridge, target, messages, writes } = harness();
  sendFolderWrite(bridge, target, { ...base, offset: 0 });

  const reply = await response(messages);
  assert.equal(reply.error, "Chunked folder writes need a boolean finish");
  assert.equal(writes.length, 0);
});

test("a finish flag without an offset is rejected", async () => {
  const { bridge, target, messages, writes } = harness();
  sendFolderWrite(bridge, target, { ...base, finish: false });

  const reply = await response(messages);
  assert.equal(reply.error, "Chunked folder writes need a nonnegative integer offset");
  assert.equal(writes.length, 0);
});

test("a non-boolean finish flag is rejected", async () => {
  for (const finish of ["false", 0, null]) {
    const { bridge, target, messages, writes } = harness();
    sendFolderWrite(bridge, target, { ...base, offset: 0, finish });

    const reply = await response(messages);
    assert.equal(reply.error, "Chunked folder writes need a boolean finish", `finish ${String(finish)} must be refused`);
    assert.equal(writes.length, 0);
  }
});

test("a valid chunk forwards the offset and finish unchanged", async () => {
  const { bridge, target, messages, writes } = harness();
  sendFolderWrite(bridge, target, { ...base, offset: 1_048_576, finish: false });
  await response(messages);

  assert.deepEqual(writes, [{ create: true, offset: 1_048_576, finish: false }]);
});

test("a whole-file write carries neither an offset nor a finish flag", async () => {
  const { bridge, target, messages, writes } = harness();
  sendFolderWrite(bridge, target, { ...base, create: false });
  await response(messages);

  assert.deepEqual(writes, [{ create: false, offset: undefined, finish: undefined }]);
});
