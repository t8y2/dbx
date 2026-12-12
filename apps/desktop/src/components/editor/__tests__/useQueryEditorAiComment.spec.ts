// @vitest-environment happy-dom

import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createApp, h, reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiContext } from "@/lib/ai/ai";
import type { ConnectionConfig } from "@/types/database";
import type { AiConfigItem } from "@/types/ai";
import { useQueryEditorAiComment } from "../useQueryEditorAiComment";
import type { QueryEditorProps } from "../queryEditorTypes";

const aiCancelStream = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const buildAiContextMock = vi.hoisted(() => vi.fn());
const runAgentStreamMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, aiCancelStream };
});

vi.mock("@/lib/ai/ai", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, buildAiContext: buildAiContextMock, runAgentStream: runAgentStreamMock };
});

type Options = Parameters<typeof useQueryEditorAiComment>[0];

const configItem: AiConfigItem = {
  id: "cfg-1",
  name: "测试配置",
  provider: "openai",
  apiKey: "test-key",
  authMethod: "api-key",
  endpoint: "https://example.invalid/v1",
  model: "gpt-4o-mini",
  apiStyle: "completions",
};
const connection = { id: "conn-a", db_type: "sqlite", name: "uat" } as unknown as ConnectionConfig;
const aiContext = { connectionId: "conn-a" } as AiContext;
const SQL_TEXT = "```sql\nSELECT 1;\n```";
const cleanups: Array<() => void> = [];

beforeEach(() => {
  buildAiContextMock.mockReset().mockResolvedValue(aiContext);
  runAgentStreamMock.mockReset().mockImplementation(async (_input, _history, onEvent) => {
    onEvent({ type: "text_delta", delta: SQL_TEXT });
    onEvent({ type: "agent_end" });
    return SQL_TEXT;
  });
  vi.mocked(aiCancelStream).mockClear();
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function createHarness(overrides: { props?: Partial<QueryEditorProps>; isSqlLanguage?: () => boolean } = {}) {
  const props = reactive<QueryEditorProps>({ modelValue: "", tabId: "tab-a", connectionId: "conn-a", ...overrides.props });
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({ parent: host, state: EditorState.create({ doc: props.modelValue, selection: { anchor: props.modelValue.length } }) });
  const toast = vi.fn((_message: string, _options?: unknown) => 1);
  const dismissToast = vi.fn();
  const settingsStore = { activeModel: { configId: "cfg-1", modelId: "gpt-4o-mini" }, aiConfigs: [configItem], activeEffort: null } as unknown as Options["settingsStore"];
  const connectionStore = { getConfig: vi.fn(() => connection) } as unknown as Options["connectionStore"];
  let state!: ReturnType<typeof useQueryEditorAiComment>;
  const app = createApp({
    setup() {
      state = useQueryEditorAiComment({
        props,
        settingsStore,
        connectionStore,
        isSqlLanguage: overrides.isSqlLanguage ?? (() => true),
        getCurrentView: () => view,
        t: ((key: string) => key) as unknown as Options["t"],
        toast: toast as unknown as Options["toast"],
        dismissToast: dismissToast as unknown as Options["dismissToast"],
      });
      return () => h("div");
    },
  });
  const mountHost = document.createElement("div");
  app.mount(mountHost);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    app.unmount();
  };
  cleanups.push(() => {
    unmount();
    view.destroy();
    host.remove();
    mountHost.remove();
  });
  function setDoc(text: string) {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
  }
  return { props, view, toast, dismissToast, connectionStore, state, setDoc, unmount };
}

describe("useQueryEditorAiComment", () => {
  it("普通 SQL 行按 Enter 不消费按键也不调用 AI", () => {
    const harness = createHarness();
    harness.setDoc("SELECT 1;");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(false);
    expect(runAgentStreamMock).not.toHaveBeenCalled();
  });

  it("注释行按 Enter 生成 SQL 并插入到注释下方", async () => {
    const harness = createHarness();
    const doc = "-- ? 查询前 10 个用户";
    harness.setDoc(doc);
    const lineTo = harness.view.state.doc.lineAt(1).to;
    const dispatchSpy = vi.spyOn(harness.view, "dispatch");

    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(buildAiContextMock).toHaveBeenCalled());
    expect(buildAiContextMock).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "conn-a", database: "", sql: doc }), connection, { excludeQueryResult: true });
    await vi.waitFor(() => expect(runAgentStreamMock).toHaveBeenCalled());
    const input = runAgentStreamMock.mock.calls[0][0];
    expect(input).toMatchObject({ action: "generate", mode: "ask", instruction: "查询前 10 个用户", taskContractUserRequest: "查询前 10 个用户" });
    expect(input.config.model).toBe("gpt-4o-mini");

    await vi.waitFor(() => expect(dispatchSpy).toHaveBeenCalled());
    const change = dispatchSpy.mock.calls.find(([spec]) => spec.changes)?.[0].changes;
    expect(change).toEqual({ from: lineTo, insert: "\nSELECT 1;" });
    expect(harness.view.state.doc.toString()).toBe(`${doc}\nSELECT 1;`);
    expect(harness.toast).toHaveBeenCalledWith("ai.sqlCommentGenerating", { persistent: true, loading: true });
    await vi.waitFor(() => expect(harness.dismissToast).toHaveBeenCalledWith(1));
  });

  it("非 SQL 语言、只读与无连接时不调用 AI", () => {
    for (const options of [{ isSqlLanguage: () => false }, { props: { readOnly: true } }, { props: { connectionId: undefined } }]) {
      const harness = createHarness(options);
      harness.setDoc("-- ? 指令");
      expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(false);
    }
    expect(runAgentStreamMock).not.toHaveBeenCalled();
  });

  it("生成期间重复触发会取消当前请求", async () => {
    const gate = Promise.withResolvers<void>();
    runAgentStreamMock.mockImplementation(() => gate.promise);
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(runAgentStreamMock).toHaveBeenCalled());

    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    expect(aiCancelStream).toHaveBeenCalledTimes(1);
    expect(aiCancelStream).toHaveBeenCalledWith(expect.any(String));
    expect(harness.dismissToast).toHaveBeenCalledWith(1);
    gate.resolve();
  });

  it("卸载组件会取消生成中的请求", async () => {
    const gate = Promise.withResolvers<void>();
    runAgentStreamMock.mockImplementation(() => gate.promise);
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(runAgentStreamMock).toHaveBeenCalled());

    harness.unmount();
    expect(aiCancelStream).toHaveBeenCalledTimes(1);
  });

  it("没有代码块时不插入 SQL，仅提示空结果", async () => {
    runAgentStreamMock.mockImplementation(async (_input, _history, onEvent) => {
      onEvent({ type: "agent_end" });
      return "";
    });
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    const dispatchSpy = vi.spyOn(harness.view, "dispatch");

    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(harness.toast).toHaveBeenCalledWith("ai.sqlCommentEmpty"));
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it("接受方言标签代码块（postgres）", async () => {
    const text = "```postgres\nSELECT 8;\n```";
    runAgentStreamMock.mockImplementation(async (_input, _history, onEvent) => {
      onEvent({ type: "text_delta", delta: text });
      onEvent({ type: "agent_end" });
      return text;
    });
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(harness.view.state.doc.toString()).toBe("-- ? 指令\nSELECT 8;"));
  });

  it("澄清式纯文本回复不插入编辑器并提示空结果", async () => {
    const clarification = "您想统计哪个表？可以补充时间范围。";
    runAgentStreamMock.mockImplementation(async (_input, _history, onEvent) => {
      onEvent({ type: "text_delta", delta: clarification });
      onEvent({ type: "agent_end" });
      return clarification;
    });
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    const dispatchSpy = vi.spyOn(harness.view, "dispatch");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(harness.toast).toHaveBeenCalledWith("ai.sqlCommentEmpty"));
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it("流式期间文档被清空时静默丢弃结果，不报错也不插入", async () => {
    const gate = Promise.withResolvers<string>();
    runAgentStreamMock.mockImplementation(async (_input, _history, onEvent) => {
      onEvent({ type: "text_delta", delta: "```sql\nSELECT 9;\n```" });
      return await gate.promise;
    });
    const harness = createHarness();
    harness.setDoc("SELECT 0;\n-- ? 指令");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(gate.resolve).toBeDefined());
    // 行外缩短文档：lineFrom 越过新文档长度，历史上会触发 lineAt 的 RangeError。
    harness.setDoc("SELECT");
    const dispatchSpy = vi.spyOn(harness.view, "dispatch");
    gate.resolve("```sql\nSELECT 9;\n```");
    await vi.waitFor(() => expect(harness.state.isGenerating.value).toBe(false));
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(harness.toast).not.toHaveBeenCalledWith(expect.stringContaining("ai.requestFailed"));
  });

  it("切换 Tab 取消生成中的请求并清理提示", async () => {
    const gate = Promise.withResolvers<string>();
    runAgentStreamMock.mockImplementation(() => gate.promise);
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(true);
    await vi.waitFor(() => expect(runAgentStreamMock).toHaveBeenCalled());

    harness.props.tabId = "tab-b";
    await vi.waitFor(() => expect(aiCancelStream).toHaveBeenCalledTimes(1));
    expect(harness.dismissToast).toHaveBeenCalledWith(1);
    expect(harness.state.isGenerating.value).toBe(false);
    gate.resolve("```sql\nSELECT 10;\n```");
  });

  it("多光标与非空选区时不消费 Enter", () => {
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    harness.view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(7)]) });
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(false);
    harness.view.dispatch({ selection: { anchor: 2, head: 6 } });
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(false);
    expect(runAgentStreamMock).not.toHaveBeenCalled();
  });

  it("光标在 -- 之前不消费 Enter", () => {
    const harness = createHarness();
    harness.setDoc("-- ? 指令");
    harness.view.dispatch({ selection: { anchor: 0 } });
    expect(harness.state.tryGenerateOnEnter(harness.view)).toBe(false);
    expect(runAgentStreamMock).not.toHaveBeenCalled();
  });
});
