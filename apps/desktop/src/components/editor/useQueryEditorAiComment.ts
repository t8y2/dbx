import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import type { EditorView as EditorViewType } from "@codemirror/view";
import * as api from "@/lib/backend/api";
import type { AgentEvent } from "@/lib/backend/tauri";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { buildAiContext, runAgentStream } from "@/lib/ai/ai";
import { isAiConfigModelCandidate } from "@/lib/ai/aiConfigCandidates";
import { runtimeEffortFromPreference } from "@/lib/ai/aiEffortPreference";
import { uuid } from "@/lib/common/utils";
import { translateBackendError, type BackendErrorTranslate } from "@/i18n/backend-errors";
import { extractGeneratedSql, parseAiCommentTrigger } from "@/lib/editor/sqlAiComment";
import { getAiProviderPreset, normalizeAiConfig, useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToast } from "@/composables/useToast";
import type { AiConfig } from "@/types/ai";
import type { QueryEditorProps } from "./queryEditorTypes";

export interface QueryEditorAiCommentOptions {
  props: Readonly<QueryEditorProps>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  /** The editor only handles this trigger for SQL documents. */
  isSqlLanguage: () => boolean;
  /** Returns the live editor view, used to discard results from a replaced view. */
  getCurrentView?: () => EditorViewType | null;
  t: BackendErrorTranslate;
  toast: ReturnType<typeof useToast>["toast"];
  dismissToast: ReturnType<typeof useToast>["dismissToast"];
}

interface GenerateTarget {
  sessionId: string;
  tabId: string | undefined;
  view: EditorViewType;
  lineFrom: number;
  lineTo: number;
  commentText: string;
}

/**
 * Handles Enter on a `-- ? <instruction>` comment line by generating SQL with
 * the active AI config and inserting it below the comment, without executing.
 */
export function useQueryEditorAiComment(options: QueryEditorAiCommentOptions): {
  tryGenerateOnEnter: (view: EditorViewType) => boolean;
  isGenerating: Ref<boolean>;
  cancel: () => void;
} {
  const { props, settingsStore, connectionStore, t, toast, dismissToast } = options;
  const isGenerating = ref(false);
  let target: GenerateTarget | null = null;
  let generatingToastId: number | undefined;

  function finish(): void {
    if (generatingToastId !== undefined) {
      dismissToast(generatingToastId);
      generatingToastId = undefined;
    }
    isGenerating.value = false;
    target = null;
  }

  /** Cancel the in-flight generation, if any. Safe to call repeatedly. */
  function cancel(): void {
    if (!target) return;
    void api.aiCancelStream(target.sessionId).catch(() => {});
    finish();
  }

  /** Resolve the same active model config the AI panel sends with. */
  function resolveConfig(): AiConfig | null {
    const activeModel = settingsStore.activeModel;
    if (!activeModel) return null;
    const item = settingsStore.aiConfigs.find((config) => config.id === activeModel.configId);
    if (!item) return null;
    if (!isAiConfigModelCandidate(item, getAiProviderPreset(item.provider, item.endpoint).requiresApiKey, isTauriRuntime())) return null;
    return normalizeAiConfig({ ...item, model: activeModel.modelId, runtimeEffort: runtimeEffortFromPreference(settingsStore.activeEffort) });
  }

  async function generate(config: AiConfig, instruction: string, currentTarget: GenerateTarget): Promise<void> {
    const { sessionId, view, lineFrom, lineTo, commentText, tabId } = currentTarget;
    let text = "";
    try {
      const connection = connectionStore.getConfig(props.connectionId!);
      if (!connection || target?.sessionId !== sessionId) return;
      const context = await buildAiContext({ connectionId: props.connectionId!, database: props.database ?? "", schema: props.schema, sql: view.state.doc.toString() }, connection, { excludeQueryResult: true });
      if (target?.sessionId !== sessionId) return;
      const onEvent = (event: AgentEvent): void => {
        if (event.type === "text_delta") text += event.delta;
      };
      await runAgentStream({ config, action: "generate", mode: "ask", instruction, taskContractUserRequest: instruction, context }, undefined, onEvent, sessionId);
      if (target?.sessionId !== sessionId || props.tabId !== tabId || props.readOnly) return;
      // The document may have shrunk while the stream was in flight; lineAt would throw a RangeError, so drop stale results silently.
      if (lineFrom > view.state.doc.length) return;
      const commentLine = view.state.doc.lineAt(lineFrom);
      if (commentLine.from !== lineFrom || commentLine.text !== commentText) return;
      if (options.getCurrentView && options.getCurrentView() !== view) return;
      const sql = extractGeneratedSql(text);
      if (!sql) {
        toast(t("ai.sqlCommentEmpty"));
        return;
      }
      view.dispatch({ changes: { from: lineTo, insert: `\n${sql}` }, selection: { anchor: lineTo + 1 + sql.length } });
    } catch (error) {
      if (target?.sessionId === sessionId) toast(`${t("ai.requestFailed")}\n\n${translateBackendError(t, error)}`, 5000);
    } finally {
      if (target?.sessionId === sessionId) finish();
    }
  }

  /**
   * Consume Enter when the cursor sits on an AI comment line.
   *
   * @returns `true` when this callback handled the key, otherwise the normal
   *   newline flow should run.
   */
  function tryGenerateOnEnter(view: EditorViewType): boolean {
    if (!options.isSqlLanguage() || props.readOnly || props.hideExecutionControls || !props.connectionId) return false;
    // Only a single collapsed caret qualifies; multi-cursor and selected text stay with the normal newline flow.
    const { ranges, main } = view.state.selection;
    if (ranges.length !== 1 || !main.empty) return false;
    const head = main.head;
    const line = view.state.doc.lineAt(head);
    const parsed = parseAiCommentTrigger(line, head);
    if (!parsed) return false;
    if (target) {
      cancel();
      return true;
    }
    const config = resolveConfig();
    if (!config) return false;
    if (!connectionStore.getConfig(props.connectionId)) return false;

    const currentTarget: GenerateTarget = { sessionId: uuid(), tabId: props.tabId, view, lineFrom: line.from, lineTo: parsed.lineTo, commentText: line.text };
    target = currentTarget;
    isGenerating.value = true;
    generatingToastId = toast(t("ai.sqlCommentGenerating"), { persistent: true, loading: true });
    void generate(config, parsed.instruction, currentTarget);
    return true;
  }

  // QueryEditor instances are reused across tab switches without unmounting; a
  // tab or connection change must release the in-flight stream and its toast,
  // or the stale generation would swallow the next Enter on the new tab.
  watch([() => props.tabId, () => props.connectionId], () => cancel());
  onBeforeUnmount(() => cancel());

  return { tryGenerateOnEnter, isGenerating, cancel };
}
