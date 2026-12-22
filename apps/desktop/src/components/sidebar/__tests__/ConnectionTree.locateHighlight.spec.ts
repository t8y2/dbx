import { readFileSync } from "node:fs";
import ts from "typescript";
import { parse } from "vue/compiler-sfc";
import { nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = parse(readFileSync(new URL("../ConnectionTree.vue", import.meta.url), "utf8")).descriptor.scriptSetup!.content;
const script = ts.createSourceFile("ConnectionTree.ts", source, ts.ScriptTarget.Latest, true);
const names = new Set(["highlightedNodeId", "highlightTimer", "waitForSidebarRenderFrame", "flashSidebarNode"]);
const statements = script.statements.filter((statement) => {
  if (ts.isFunctionDeclaration(statement)) return names.has(statement.name?.text ?? "");
  return ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => names.has(declaration.name.getText(script)));
});
const compiled = ts.transpileModule(statements.map((statement) => statement.getText(script)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture() {
  const windowStub = {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
    clearTimeout: (id: number) => globalThis.clearTimeout(id),
    setTimeout: (callback: () => void, delay: number) => globalThis.setTimeout(callback, delay) as unknown as number,
  };
  return new Function("ref", "nextTick", "window", `${compiled}; return { highlightedNodeId, flashSidebarNode };`)(ref, nextTick, windowStub) as {
    highlightedNodeId: { value: string | null };
    flashSidebarNode: (nodeId: string) => Promise<void>;
  };
}

describe("sidebar locate highlight", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("highlights the located row for the locate flash duration", async () => {
    const { highlightedNodeId, flashSidebarNode } = fixture();

    await flashSidebarNode("table-1");
    expect(highlightedNodeId.value).toBe("table-1");

    await vi.advanceTimersByTimeAsync(2199);
    expect(highlightedNodeId.value).toBe("table-1");

    await vi.advanceTimersByTimeAsync(1);
    expect(highlightedNodeId.value).toBeNull();
  });

  it("restarts the flash when locating the same row again", async () => {
    const { highlightedNodeId, flashSidebarNode } = fixture();

    await flashSidebarNode("table-1");
    await vi.advanceTimersByTimeAsync(1500);
    await flashSidebarNode("table-1");

    // The first timer must not clear the restarted highlight.
    await vi.advanceTimersByTimeAsync(1500);
    expect(highlightedNodeId.value).toBe("table-1");

    await vi.advanceTimersByTimeAsync(700);
    expect(highlightedNodeId.value).toBeNull();
  });

  it("does not let an older locate clear a newer row's highlight", async () => {
    const { highlightedNodeId, flashSidebarNode } = fixture();

    await flashSidebarNode("table-1");
    await vi.advanceTimersByTimeAsync(1000);
    await flashSidebarNode("table-2");

    await vi.advanceTimersByTimeAsync(1500);
    expect(highlightedNodeId.value).toBe("table-2");

    await vi.advanceTimersByTimeAsync(700);
    expect(highlightedNodeId.value).toBeNull();
  });
});
