// @vitest-environment happy-dom
//
// Mounted smoke test for the AI panel. The app loads the AI config at startup,
// so the panel normally mounts with `isAiConfigLoaded` already true and its
// `immediate` default-selection watcher runs during setup. That path once read
// `boundConnection` before it was declared, and the TDZ ReferenceError kept the
// panel from opening at all.
import { createApp, h, nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import i18n from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import AiAssistant from "@/components/editor/AiAssistant.vue";
import { beginPanelResize, endPanelResize } from "@/lib/app/panelResizeState";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToast } from "@/composables/useToast";
import { schemaOptionsCacheKey } from "@/composables/useSchemaOptions";
import { invalidateSchemaOptionsCache, schemaOptionsByKey } from "@/lib/database/schemaOptionsCache";
import type { ConnectionConfig, QueryTab } from "@/types/database";
import type { PluginAiRecommendationHostUpdate } from "@/lib/plugins/pluginHostBridge";
import { queryErrorSelection, type AiExternalContextRequest } from "@/lib/ai/aiExternalContext";
import type { AiContext, AiRequestInput } from "@/lib/ai/ai";
import { buildAgentRequest } from "@/lib/ai/ai";
import { AI_SELECTION_CONTEXT_MAX_CHARS } from "@/lib/ai/aiAttachments";
import type { UserSkillsListResult } from "@/types/userSkills";

const aiAssistantMountApi = vi.hoisted(() => ({
  listUserSkills: vi.fn<() => Promise<UserSkillsListResult>>(),
  conversations: [] as Array<Record<string, unknown>>,
  runAgentStream: undefined as undefined | ((onEvent: (event: { type: string; delta?: string }) => void) => Promise<string>),
  // #10058: the request the panel actually hands to the backend, and every
  // conversation record it asks to persist. Asserting on the outgoing request is
  // the only way to show a selection/binding was applied *before* the send.
  runAgentStreamInputs: [] as unknown[],
  // Second argument: the model-facing history the panel built for that request.
  runAgentStreamHistories: [] as unknown[],
  // Fifth argument: the custom prompt context (globals, templates, skill listing).
  runAgentStreamCustoms: [] as unknown[],
  savedConversations: [] as Array<Record<string, unknown>>,
  /** Pin-save behavior for the #14226 failure/ordering tests: when set, each
   *  saveAiConversation call awaits it (a test resolves/rejects the returned
   *  promise) instead of resolving immediately. */
  pinSaveGate: undefined as undefined | (() => Promise<void>),
  /** Reached after each of those gated saves has been recorded. */
  pinSaveStarted: [] as string[],
  /** Records the streamed snapshots the pin path flushes before writing. */
  savedRunStateConversations: [] as Array<Record<string, unknown>>,
  /** Column-only pin writes, in call order. */
  savedPins: [] as Array<{ id: string; pinned: boolean; pinnedAt?: string }>,
  /** Simulates a pin write whose target row no longer exists: the backend
   *  answers `false` and nothing is recorded. */
  pinTargetMissing: false,
  /** Overrides the "disk" answer for `loadAiConversations`. */
  loadConversations: undefined as undefined | (() => Promise<Array<Record<string, unknown>>>),
  // Namespace listings the composer asks for when its pickers open (#12972).
  // Empty by default, so no existing test's behavior changes.
  databaseNames: [] as string[],
  schemaNames: [] as string[],
  // Per-database answers let a test show that retargeting reads the new target's
  // schema set rather than the list cached for the old one (#16609).
  schemaNamesByDatabase: undefined as undefined | ((database: string) => string[]),
  listSchemasCalls: [] as Array<{ connectionId: string; database: string }>,
  codeHighlighterDelayMs: 0,
  // Skill catalog + body a test wants the backend to answer with.
  skillCatalog: {
    defaultRoot: { status: "ok", skills: [] as Array<{ id: string; name: string; description: string }> },
    customRoot: null as { status: string; skills: Array<{ id: string; name: string; description: string }> } | null,
  },
  skillReadResult: undefined as undefined | { skills: Array<{ id: string; name: string; description: string; content: string }>; failures: Array<{ id: string; reason: string }> },
  skillReadCalls: [] as string[][],
  // How many times the panel asked for the catalog. The banner's Refresh and a
  // retried send both re-read it, so a count is what tells the two apart.
  skillListCalls: 0,
  // `supportsCliProviders` is a runtime capability, so a CLI model config is only a
  // valid active config under Tauri. The panel mounts on the web/http lane here
  // (false), where a CLI config is ineligible and its disabled selector never
  // renders — the skill-capability test flips this for its own duration.
  tauriRuntime: false,
  detachedWindow: false,
  // Plugin ids whose "built-in AI tools" switch is on, and the installed plugins
  // that name them (#13978). Empty by default: no connection is eligible, so no
  // existing test's behavior changes.
  pluginToolPluginIds: [] as string[],
  installedPlugins: [] as Array<Record<string, unknown>>,
  // #13978 review: defer the next conversation save so a test can toggle plugin
  // attachments while the first snapshot of a new chat is still in flight.
  deferNextConversationSave: false,
  deferredSaveResolvers: [] as Array<() => void>,
  // #13978 review: targeted attachment patches and recovered run snapshots.
  pluginConnectionUpdates: [] as Array<{ conversationId: string; pluginConnectionIds: string[] }>,
  deferNextPluginConnectionUpdate: false,
  deferredPluginUpdateResolvers: [] as Array<() => void>,
  failNextPluginConnectionUpdate: false,
  savedRunStates: [] as Array<{ conversation: Record<string, unknown>; run: Record<string, unknown> }>,
  // Queued runs the panel recovers on mount; a test supplies its own. The mock is
  // a spy (not a plain function) so the detached-window test can assert the
  // recovery read never happens.
  runs: [] as unknown[],
  loadAiRuns: vi.fn(async () => aiAssistantMountApi.runs as never),
  aiCancelStream: vi.fn(async () => true),
  disabledWebSearchStatus: () => ({
    enabled: false,
    configured: false,
    usable: false,
    activeProvider: "tavily",
  }),
  webSearchStatus: undefined as unknown,
}));

// `onMounted` imports the syntax highlighter lazily; this module-level delay stands in for the
// loaded CI runner where that import resolves well after the DOM is ready.
vi.mock("@/lib/ai/aiCodeHighlighter", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createAiShikiCodeHighlighter: async (...args: unknown[]) => {
      const delay = aiAssistantMountApi.codeHighlighterDelayMs;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return (actual.createAiShikiCodeHighlighter as (...innerArgs: unknown[]) => Promise<unknown>)(...args);
    },
  };
});

vi.mock("@/lib/ai/ai", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runAgentStream: async (...args: unknown[]) => {
      aiAssistantMountApi.runAgentStreamInputs.push(args[0]);
      aiAssistantMountApi.runAgentStreamHistories.push(args[1]);
      aiAssistantMountApi.runAgentStreamCustoms.push(args[4]);
      const onEvent = args[2] as (event: { type: string; delta?: string }) => void;
      return aiAssistantMountApi.runAgentStream?.(onEvent) ?? "";
    },
  };
});

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => aiAssistantMountApi.tauriRuntime }));
vi.mock("@/lib/app/windowContext", async (original) => ({
  ...(await original<typeof import("@/lib/app/windowContext")>()),
  isDetachedWindow: () => aiAssistantMountApi.detachedWindow,
}));

// Reka's popover does not survive this harness: once a `PopoverContent` sibling
// exists, the trigger's merged click handler is dropped on its re-render, so a
// click can never open one (verified against a bare reka root in isolation).
// The panel's own logic is what these tests are about — the skill selector's open
// state, the listed rows, the chips — so the popover is stubbed to the same
// observable contract: trigger toggles, content renders only while open, and the
// closed state still emits no `[data-slot="popover-content"]`.
vi.mock("@/components/ui/popover", async () => {
  const { cloneVNode, defineComponent, h, inject, provide, ref, watch } = await import("vue");
  const contextKey = Symbol("popover-stub");
  const passthrough = (name: string) =>
    defineComponent({
      name,
      setup(_, { slots }) {
        return () => h("div", slots.default?.());
      },
    });
  const Popover = defineComponent({
    name: "PopoverStub",
    props: { open: { type: Boolean, default: false } },
    emits: ["update:open"],
    setup(props, { emit, slots }) {
      const open = ref(props.open);
      watch(
        () => props.open,
        (value) => {
          open.value = value;
        },
      );
      provide(contextKey, {
        open,
        toggle: () => {
          open.value = !open.value;
          emit("update:open", open.value);
        },
      });
      return () => h("div", { "data-slot": "popover" }, slots.default?.());
    },
  });
  const PopoverTrigger = defineComponent({
    name: "PopoverTriggerStub",
    setup(_, { slots }) {
      const context = inject<{ open: { value: boolean }; toggle: () => void } | undefined>(contextKey);
      // `as-child` semantics for a plain element trigger (the attributes land on
      // the caller's own button, which is what the panel's tests read); a trigger
      // built from a component keeps its own element and gets a wrapper instead.
      return () => {
        const attributes = {
          "data-slot": "popover-trigger",
          "aria-expanded": String(context?.open.value ?? false),
          onClick: () => context?.toggle(),
        };
        const children = slots.default?.() ?? [];
        const child = Array.isArray(children) ? children[0] : children;
        return child && typeof child.type === "string" ? cloneVNode(child, attributes) : h("span", attributes, children);
      };
    },
  });
  const PopoverContent = defineComponent({
    name: "PopoverContentStub",
    setup(_, { slots }) {
      const context = inject<{ open: { value: boolean } } | undefined>(contextKey);
      // `role="dialog"` mirrors reka's own content role, which the panel's tests read.
      return () => (context?.open.value ? h("div", { "data-slot": "popover-content", role: "dialog" }, slots.default?.()) : null);
    },
  });
  return { Popover, PopoverTrigger, PopoverContent, PopoverAnchor: passthrough("PopoverAnchorStub") };
});

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const empty = () => Promise.resolve([]);
  return {
    ...actual,
    // A test can swap the list the "disk" answers with, so a reload during an
    // in-flight pin write can return the stale pre-pin record (#14226 review).
    loadAiConversations: () => (aiAssistantMountApi.loadConversations ?? (() => Promise.resolve(aiAssistantMountApi.conversations)))(),
    loadAiRuns: aiAssistantMountApi.loadAiRuns,
    aiCancelStream: aiAssistantMountApi.aiCancelStream,
    loadWebSearchStatus: () => Promise.resolve(aiAssistantMountApi.webSearchStatus ?? aiAssistantMountApi.disabledWebSearchStatus()),
    updateAiConversationPluginConnections: (conversationId: string, pluginConnectionIds: string[]) => {
      aiAssistantMountApi.pluginConnectionUpdates.push({ conversationId, pluginConnectionIds: [...pluginConnectionIds] });
      if (aiAssistantMountApi.failNextPluginConnectionUpdate) {
        aiAssistantMountApi.failNextPluginConnectionUpdate = false;
        return Promise.reject(new Error("db write failed"));
      }
      if (aiAssistantMountApi.deferNextPluginConnectionUpdate) {
        aiAssistantMountApi.deferNextPluginConnectionUpdate = false;
        return new Promise<void>((resolve) => aiAssistantMountApi.deferredPluginUpdateResolvers.push(resolve));
      }
      return Promise.resolve();
    },
    saveAiConversation: (conversation: Record<string, unknown>) => {
      aiAssistantMountApi.savedConversations.push(conversation);
      if (aiAssistantMountApi.deferNextConversationSave) {
        aiAssistantMountApi.deferNextConversationSave = false;
        return new Promise<void>((resolve) => aiAssistantMountApi.deferredSaveResolvers.push(resolve));
      }
      const gate = aiAssistantMountApi.pinSaveGate;
      if (!gate) return Promise.resolve();
      // Gated saves are the pin tests' stand-in for a slow/failing write.
      aiAssistantMountApi.pinSaveStarted.push(String(conversation.id));
      return gate();
    },
    // The pin toggle is a column-only write (#14226); it shares the same gate so
    // the failure/ordering tests drive one knob. A gated call is recorded only
    // once it succeeded, so `savedPins` is what actually reached disk. A missing
    // target answers `false` — the row was deleted meanwhile (#14226 review).
    saveAiConversationPin: (id: string, pinned: boolean, pinnedAt?: string) => {
      const record = { id, pinned, pinnedAt };
      const finish = () => {
        if (aiAssistantMountApi.pinTargetMissing) return false;
        aiAssistantMountApi.savedPins.push(record);
        return true;
      };
      const gate = aiAssistantMountApi.pinSaveGate;
      if (!gate) return Promise.resolve(finish());
      aiAssistantMountApi.pinSaveStarted.push(id);
      return gate().then(finish);
    },
    // The pin path flushes a run's streamed snapshot first; the panel only
    // mirrors that record into the list once the write succeeds, so the mock has
    // to resolve for the "#14226 review" test to exercise the flushed state.
    saveAiRunState: (conversation: Record<string, unknown>, run: Record<string, unknown>) => {
      aiAssistantMountApi.savedRunStates.push({ conversation, run });
      aiAssistantMountApi.savedRunStateConversations.push(conversation);
      return Promise.resolve();
    },
    // The send path consults the skill catalog (metadata only — bodies are read
    // on demand by the use_skill tool); an empty catalog keeps sends skill-free.
    //
    // One catalog mock serves both callers. It counts (the send path and a
    // refreshed selector both read the catalog, so a count tells them apart),
    // then delegates to the shared mock that afterEach re-arms. A test supplies a
    // catalog either by writing `skillCatalog` — the installed default
    // implementation reads it back — or by driving that mock directly.
    listUserSkills: () => {
      aiAssistantMountApi.skillListCalls += 1;
      return aiAssistantMountApi.listUserSkills();
    },
    readUserSkills: (ids: string[]) => {
      aiAssistantMountApi.skillReadCalls.push(ids);
      const result = aiAssistantMountApi.skillReadResult;
      return result ? Promise.resolve(result) : Promise.reject(new Error("readUserSkills not configured"));
    },
    loadAiConfigs: empty,
    saveAiConfigItem: () => Promise.resolve(),
    listPlugins: () => Promise.resolve(aiAssistantMountApi.installedPlugins as never),
    getAiPluginToolPlugins: () => Promise.resolve(aiAssistantMountApi.pluginToolPluginIds),
    loadPromptTemplates: empty,
    getAiGlobalCustomInstructions: () => Promise.resolve(""),
    saveAiChatSelection: () => Promise.resolve(),
    loadAiChatSelection: () => Promise.resolve(null),
    // Metadata reads a real send performs before `runAgentStream`. Without these
    // the panel would hit the HTTP backend inside happy-dom and the request
    // would never leave, which is exactly the moment under test.
    listSchemas: (connectionId: string, database: string) => {
      aiAssistantMountApi.listSchemasCalls.push({ connectionId, database });
      const names = aiAssistantMountApi.schemaNamesByDatabase?.(database) ?? aiAssistantMountApi.schemaNames;
      return Promise.resolve(names);
    },
    listDatabases: () => Promise.resolve(aiAssistantMountApi.databaseNames.map((name) => ({ name }))),
    // `loadDatabaseOptions`/`loadSchemaOptions` call `ensureConnected`, which
    // probes health for an already-flagged connection; without this stub the
    // probe would reach the HTTP backend.
    checkConnectionHealth: () => Promise.resolve({ ok: true }),
    listTables: empty,
    getColumns: empty,
    listIndexes: empty,
    listForeignKeys: empty,
    loadDocsAnnotations: () => Promise.resolve(null),
  };
});

const cleanups: Array<() => void> = [];

afterEach(() => {
  endPanelResize();
  vi.unstubAllGlobals();
  aiAssistantMountApi.conversations = [];
  aiAssistantMountApi.runAgentStream = undefined;
  aiAssistantMountApi.runAgentStreamInputs = [];
  aiAssistantMountApi.runAgentStreamHistories = [];
  aiAssistantMountApi.runAgentStreamCustoms = [];
  aiAssistantMountApi.savedConversations = [];
  aiAssistantMountApi.pinSaveGate = undefined;
  aiAssistantMountApi.pinSaveStarted = [];
  aiAssistantMountApi.savedRunStateConversations = [];
  aiAssistantMountApi.savedPins = [];
  aiAssistantMountApi.pinTargetMissing = false;
  aiAssistantMountApi.loadConversations = undefined;
  aiAssistantMountApi.databaseNames = [];
  aiAssistantMountApi.schemaNames = [];
  aiAssistantMountApi.schemaNamesByDatabase = undefined;
  aiAssistantMountApi.listSchemasCalls = [];
  invalidateSchemaOptionsCache("postgres");
  schemaOptionsByKey.value = {};
  aiAssistantMountApi.codeHighlighterDelayMs = 0;
  aiAssistantMountApi.skillCatalog = { defaultRoot: { status: "ok", skills: [] }, customRoot: null };
  aiAssistantMountApi.skillReadResult = undefined;
  aiAssistantMountApi.skillReadCalls = [];
  aiAssistantMountApi.skillListCalls = 0;
  aiAssistantMountApi.tauriRuntime = false;
  aiAssistantMountApi.detachedWindow = false;
  aiAssistantMountApi.pluginToolPluginIds = [];
  aiAssistantMountApi.installedPlugins = [];
  aiAssistantMountApi.deferNextConversationSave = false;
  aiAssistantMountApi.deferredSaveResolvers = [];
  aiAssistantMountApi.pluginConnectionUpdates = [];
  aiAssistantMountApi.deferNextPluginConnectionUpdate = false;
  aiAssistantMountApi.deferredPluginUpdateResolvers = [];
  aiAssistantMountApi.failNextPluginConnectionUpdate = false;
  aiAssistantMountApi.savedRunStates = [];
  aiAssistantMountApi.runs = [];
  aiAssistantMountApi.loadAiRuns.mockClear();
  // Reset the shared catalog mock, then re-arm the default implementation that
  // reads `skillCatalog`: `mockReset()` alone leaves it returning undefined, so
  // every test would start from a broken catalog.
  aiAssistantMountApi.listUserSkills.mockReset();
  aiAssistantMountApi.listUserSkills.mockImplementation(() => Promise.resolve(aiAssistantMountApi.skillCatalog));
  while (cleanups.length) cleanups.pop()?.();
  aiAssistantMountApi.aiCancelStream.mockClear();
  aiAssistantMountApi.webSearchStatus = undefined;
});

function stubResizeObserver(): Array<{ callback: ResizeObserverCallback; targets: Element[] }> {
  const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      callback: ResizeObserverCallback;
      targets: Element[] = [];

      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        observers.push(this as unknown as { callback: ResizeObserverCallback; targets: Element[] });
      }

      observe(target: Element) {
        this.targets.push(target);
      }

      unobserve() {}
      disconnect() {}
    },
  );
  return observers;
}

async function mountPanel(aiConfigLoaded: boolean, connection?: ConnectionConfig, configureSettings?: (settings: ReturnType<typeof useSettingsStore>) => void, pluginRecommendations?: PluginAiRecommendationHostUpdate, extraConnections: ConnectionConfig[] = [], tab?: QueryTab) {
  const pinia = createPinia();
  const errors: unknown[] = [];
  const panelRef = ref<{ openExternalContext: (request: AiExternalContextRequest) => void; selectConversationById: (convId: string) => void; prepareForWindowClose: () => Promise<void> } | null>(null);
  const app = createApp({ render: () => h(TooltipProvider, () => h(AiAssistant, { ref: panelRef, connection, pluginRecommendations, tab })) });
  app.use(pinia);
  app.use(i18n);
  app.config.errorHandler = (error) => errors.push(error);
  app.config.warnHandler = () => {};
  const settings = useSettingsStore(pinia);
  settings.isAiConfigLoaded = aiConfigLoaded;
  configureSettings?.(settings);
  if (connection) useConnectionStore(pinia).connections = [connection, ...extraConnections];
  const container = document.createElement("div");
  document.body.append(container);
  app.mount(container);
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    app.unmount();
    container.remove();
  };
  cleanups.push(unmount);
  // Let mount-time loads settle so their failures surface here too.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { errors, container, panelRef, pinia, unmount };
}

describe("AiAssistant mount", () => {
  function skillButton(label: string): HTMLButtonElement {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    return button!;
  }

  const skillCatalog: UserSkillsListResult = {
    defaultRoot: {
      status: "ok",
      skills: [
        { id: "d-one", name: "Default one", description: "" },
        { id: "d-two", name: "Default two", description: "" },
      ],
    },
    customRoot: { status: "ok", skills: [{ id: "c-one", name: "Custom one", description: "" }] },
  };

  it("selects all discovered skills without duplicates and keeps unavailable selections removable after refresh", async () => {
    // happy-dom focus events can dismiss a newly teleported Reka popover.
    const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => {});
    cleanups.push(() => focus.mockRestore());
    aiAssistantMountApi.listUserSkills.mockResolvedValue(skillCatalog);
    const { container, errors } = await mountPanel(true);
    container.querySelector<HTMLButtonElement>(".ai-skills-selector-trigger")!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors.map(String)).toEqual([]);
    expect(aiAssistantMountApi.listUserSkills).toHaveBeenCalled();
    await vi.waitFor(() => expect(document.querySelectorAll('[data-slot="popover-content"] button[aria-pressed="false"]')).toHaveLength(3));

    const count = () => container.querySelector(".ai-skills-selector-count")?.textContent?.trim();
    const selectAll = () => skillButton(i18n.global.t("ai.skillsSelectAll"));
    const clear = () => skillButton(i18n.global.t("ai.skillsDeselectAll"));
    expect(clear().disabled).toBe(true);
    skillButton("Default one").click();
    selectAll().click();
    await vi.waitFor(() => expect(count()).toBe("3"));
    expect(document.querySelectorAll('[data-slot="popover-content"] button[aria-pressed="true"]')).toHaveLength(3);
    expect(selectAll().disabled).toBe(true);
    selectAll().click();
    expect(count()).toBe("3");

    skillButton("Default one").click();
    await vi.waitFor(() => expect(selectAll().disabled).toBe(false));
    selectAll().click();
    await vi.waitFor(() => expect(count()).toBe("3"));

    aiAssistantMountApi.listUserSkills.mockResolvedValue({
      defaultRoot: {
        status: "ok",
        skills: [
          { id: "d-two", name: "Default two", description: "" },
          { id: "d-three", name: "Default three", description: "" },
        ],
      },
      customRoot: null,
    });
    skillButton(i18n.global.t("ai.skillsRefresh")).click();
    await vi.waitFor(() => expect(selectAll().disabled).toBe(false));
    selectAll().click();
    await vi.waitFor(() => expect(count()).toBe("4"));
    expect(container.textContent).toContain("c-one");
    expect(container.textContent).toContain("d-one");

    aiAssistantMountApi.listUserSkills.mockResolvedValue({ defaultRoot: { status: "missing", skills: [] }, customRoot: null });
    skillButton(i18n.global.t("ai.skillsRefresh")).click();
    await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("ai.skillsEmpty")));
    expect(selectAll().disabled).toBe(true);
    expect(clear().disabled).toBe(false);
    clear().click();
    await vi.waitFor(() => expect(count()).toBeUndefined());
    expect(clear().disabled).toBe(true);
    expect(errors.map(String)).toEqual([]);
  });

  it("disables select-all during loading and errors but still allows clearing selected skills and retrying", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(() => {});
    cleanups.push(() => focus.mockRestore());
    aiAssistantMountApi.listUserSkills.mockResolvedValue(skillCatalog);
    const { container, errors } = await mountPanel(true);
    container.querySelector<HTMLButtonElement>(".ai-skills-selector-trigger")!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors.map(String)).toEqual([]);
    const selectAll = () => skillButton(i18n.global.t("ai.skillsSelectAll"));
    await vi.waitFor(() => expect(selectAll().disabled).toBe(false));
    selectAll().click();
    await vi.waitFor(() => expect(container.querySelector(".ai-skills-selector-count")?.textContent).toBe("3"));

    let rejectRefresh!: (error: Error) => void;
    aiAssistantMountApi.listUserSkills.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRefresh = reject;
        }),
    );
    skillButton(i18n.global.t("ai.skillsRefresh")).click();
    await vi.waitFor(() => expect(selectAll().disabled).toBe(true));
    skillButton(i18n.global.t("ai.skillsDeselectAll")).click();
    await vi.waitFor(() => expect(container.querySelector(".ai-skills-selector-count")).toBeNull());
    rejectRefresh(new Error("QA catalog unavailable"));
    await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("ai.skillsLoadError")));
    expect(selectAll().disabled).toBe(true);
    skillButton(i18n.global.t("ai.skillsRetry")).click();
    await vi.waitFor(() => expect(selectAll().disabled).toBe(false));
    selectAll().click();
    await vi.waitFor(() => expect(container.querySelector(".ai-skills-selector-count")?.textContent).toBe("3"));
    expect(errors.map(String)).toEqual([]);
  });

  it("applies custom typography to restored message content and the prompt only", async () => {
    aiAssistantMountApi.conversations = [
      {
        id: "typography-conversation",
        title: "Typography",
        connectionName: "",
        connectionId: "",
        database: "",
        messages: [
          { role: "user", content: "User message" },
          { role: "assistant", content: "### Heading\n\nInline `value`.\n\n```sql\nSELECT 1\n```" },
        ],
        createdAt: "2026-09-27T00:00:00.000Z",
        updatedAt: "2026-09-27T00:00:00.000Z",
      },
    ];

    const { container, errors } = await mountPanel(true, undefined, (settings) => {
      settings.restoreLastConversation = true;
      settings.editorSettings.aiFontFamily = "Georgia, serif";
      settings.editorSettings.aiFontSize = 18;
    });

    const root = container.querySelector<HTMLElement>("[data-ai-assistant-root]");
    expect(root?.style.getPropertyValue("--dbx-ai-content-font-family")).toBe("Georgia, serif");
    expect(root?.style.getPropertyValue("--dbx-ai-content-font-size")).toBe("18px");
    expect(root?.style.getPropertyValue("--dbx-ai-code-font-size")).toBe("18px");
    expect(container.querySelector("[data-ai-user-message-content]")?.closest(".ai-conversation-text")).not.toBeNull();
    expect(container.querySelector("[data-ai-assistant-message-content]")?.classList.contains("ai-conversation-text")).toBe(true);
    expect(container.querySelector(".ai-markdown code")).not.toBeNull();
    expect(container.querySelector(".ai-code-block")).not.toBeNull();
    expect(container.querySelector("textarea.ai-conversation-text")).not.toBeNull();
    expect(container.firstElementChild?.firstElementChild?.classList.contains("ai-conversation-text")).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });

  it("propagates custom AI font stack to SQL and markdown code blocks and clears it on reset (#16493)", async () => {
    const customFont = "'Iosevka', 'LXGW WenKai Mono', monospace";
    aiAssistantMountApi.conversations = [
      {
        id: "sql-code-font-conversation",
        title: "SQL Code Font",
        connectionName: "",
        connectionId: "",
        database: "",
        messages: [
          { role: "user", content: "查询活跃用户" },
          {
            role: "assistant",
            content: ["说明 `users` 表：", "", "    SELECT id FROM users; -- 缩进代码块", "", "```sql", "-- 查询活跃用户", "SELECT id, name FROM users WHERE active = 1;", "```"].join("\n"),
          },
        ],
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
    ];

    let capturedSettings!: ReturnType<typeof useSettingsStore>;
    const { container, errors } = await mountPanel(true, undefined, (settings) => {
      capturedSettings = settings;
      settings.restoreLastConversation = true;
      settings.editorSettings.aiFontFamily = customFont;
      settings.editorSettings.aiFontSize = 15;
    });

    const root = container.querySelector<HTMLElement>("[data-ai-assistant-root]");
    expect(root?.style.getPropertyValue("--dbx-ai-content-font-family")).toBe(customFont);
    expect(root?.style.getPropertyValue("--dbx-ai-content-font-size")).toBe("15px");
    expect(root?.style.getPropertyValue("--dbx-ai-code-font-size")).toBe("15px");
    expect(root?.style.getPropertyValue("--dbx-ai-inline-code-font-size")).toBe("14px");
    expect(container.querySelector(".ai-code-block")).not.toBeNull();
    expect(container.querySelector(".ai-code-block code")?.textContent).toContain("查询活跃用户");
    expect(container.querySelector(".ai-markdown pre code")?.textContent).toContain("缩进代码块");

    capturedSettings.editorSettings.aiFontFamily = "";
    await nextTick();
    expect(root?.style.getPropertyValue("--dbx-ai-content-font-family")).toBe("");
    expect(root?.style.getPropertyValue("--dbx-ai-code-font-size")).toBe("15px");
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps the same typography scope while an answer streams and after it completes", async () => {
    let finishStream!: () => void;
    const streamPending = new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      onEvent({ type: "text_delta", delta: "**Streaming answer**" });
      await streamPending;
      onEvent({ type: "agent_end" });
      return "Streaming answer";
    };

    const recommendation = {
      pluginId: "sample.plugin",
      pluginName: "Sample",
      contributionId: "workbench",
      workbenchId: "cluster",
      context: { connectionId: "plugin-connection" },
      items: [{ id: "stream", label: "Stream answer", prompt: "Stream answer" }],
    };
    const { container, errors } = await mountPanel(
      true,
      { id: "plugin-connection", name: "Sample", db_type: "plugin", plugin_id: "sample.plugin", host: "localhost", port: 22, username: "", password: "" },
      (settings) => {
        settings.aiConfigs = [
          {
            id: "custom",
            name: "Custom",
            provider: "openai-compatible",
            apiKey: "test-key",
            authMethod: "api-key",
            endpoint: "https://example.com/v1",
            model: "test-model",
            apiStyle: "completions",
            isDefault: true,
          },
        ];
        settings.activeModel = { configId: "custom", modelId: "test-model" };
        settings.editorSettings.aiFontFamily = "Georgia, serif";
        settings.editorSettings.aiFontSize = 18;
      },
      recommendation,
    );

    container.querySelector<HTMLButtonElement>('button[title="Stream answer"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const streamingContent = container.querySelector<HTMLElement>("[data-ai-assistant-message-content]");
    expect(streamingContent?.classList.contains("ai-conversation-text")).toBe(true);
    expect(streamingContent?.textContent).toContain("Streaming answer");
    expect(container.querySelector("[data-ai-generation-status]")).not.toBeNull();

    finishStream();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const completedContent = container.querySelector<HTMLElement>("[data-ai-assistant-message-content]");
    expect(completedContent?.classList.contains("ai-conversation-text")).toBe(true);
    expect(completedContent?.textContent).toContain("Streaming answer");
    expect(container.querySelector("[data-ai-generation-status]")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps the real Agent mode and an interactive picker after clicking a plugin recommendation", async () => {
    const { container, errors } = await mountPanel(
      true,
      { id: "plugin-connection", name: "Sample", db_type: "plugin", plugin_id: "sample.plugin", host: "localhost", port: 22, username: "", password: "" },
      (settings) => {
        settings.defaultAiMode = "agent";
      },
      {
        pluginId: "sample.plugin",
        pluginName: "Sample",
        contributionId: "workbench",
        workbenchId: "cluster",
        context: { connectionId: "plugin-connection" },
        items: [{ id: "overview", label: "Inspect cluster", prompt: "Inspect cluster" }],
      },
    );
    expect(container.querySelector(".ai-mode-action-trigger")?.textContent).toContain(i18n.global.t("ai.modes.agent"));
    container.querySelector<HTMLButtonElement>('button[title="Inspect cluster"]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const trigger = container.querySelector<HTMLButtonElement>(".ai-mode-action-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain(i18n.global.t("ai.modes.agent"));
    expect(container.querySelector(".ai-mode-static-trigger")).toBeNull();
    trigger!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    const askButton = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((button) => button.textContent?.trim() === i18n.global.t("ai.modes.ask"));
    expect(askButton).toBeDefined();
    askButton!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(trigger?.textContent).toContain(i18n.global.t("ai.modes.ask"));
    expect(errors.map(String)).toEqual([]);
  });

  it("opens when the AI config was loaded before the panel mounted", async () => {
    expect((await mountPanel(true)).errors.map(String)).toEqual([]);
  });

  it("opens while the AI config is still loading", async () => {
    expect((await mountPanel(false)).errors.map(String)).toEqual([]);
  });

  it("renders compactable composer controls with accessible labels", async () => {
    const { errors, container } = await mountPanel(true, undefined, (settings) => {
      settings.aiConfigs = [
        {
          id: "deepseek-default",
          name: "DeepSeek",
          provider: "deepseek",
          apiKey: "test-key",
          authMethod: "api-key",
          endpoint: "https://api.deepseek.com",
          model: "deepseek-chat",
          apiStyle: "completions",
          isDefault: true,
        },
      ];
      settings.activeModel = { configId: "deepseek-default", modelId: "deepseek-chat" };
    });

    expect(errors.map(String)).toEqual([]);
    expect(container.querySelector(".ai-prompt-context-container")).not.toBeNull();
    expect(container.querySelector("[data-ai-composer-actions]")).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>(".ai-template-selector-trigger")?.getAttribute("aria-label")).toBeTruthy();
    expect(container.querySelector<HTMLButtonElement>(".ai-skills-selector-trigger")?.getAttribute("aria-label")).toBe(i18n.global.t("ai.skillsEntry"));

    const modeTrigger = container.querySelector<HTMLButtonElement>(".ai-mode-action-trigger");
    expect(modeTrigger?.getAttribute("aria-label")).toBeTruthy();
    expect(modeTrigger?.getAttribute("title")).toBe(modeTrigger?.getAttribute("aria-label"));

    const modelTrigger = container.querySelector<HTMLButtonElement>(".ai-model-selector-trigger");
    expect(modelTrigger?.getAttribute("aria-label")).toBe("deepseek-chat");
    expect(modelTrigger?.getAttribute("title")).toBe("deepseek-chat");
  });

  // Skill capability belongs to DBX's built-in AI only (prd 09-30 Req 15a). A CLI
  // user can still hold a selection, so the narrowed capability has to be stated:
  // a disabled control with no reason would read as a bug rather than a boundary.
  it("disables the skill selector with a reason under a CLI provider", async () => {
    const { errors, container } = await mountPanel(true, undefined, (settings) => {
      // A CLI config is only an eligible model when the runtime supports CLI
      // providers, so this test runs the panel on the Tauri lane.
      aiAssistantMountApi.tauriRuntime = true;
      settings.aiConfigs = [
        {
          id: "cli-default",
          name: "Claude Code",
          provider: "claude-code-cli",
          apiKey: "",
          authMethod: "api-key",
          endpoint: "",
          model: "",
          apiStyle: "completions",
          isDefault: true,
        },
      ];
      settings.activeModel = { configId: "cli-default", modelId: "" };
    });

    const trigger = container.querySelector<HTMLButtonElement>(".ai-skills-selector-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(true);
    expect(trigger!.getAttribute("aria-label")).toBe(i18n.global.t("ai.skillsUnsupportedForCliProvider"));
    expect(trigger!.getAttribute("title")).toBe(i18n.global.t("ai.skillsUnsupportedForCliProvider"));
    // A disabled button is not what keeps the popover shut — clicking must not open
    // it either, or the user reaches the silent selection state this replaces.
    trigger!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps the skill selector enabled and labelled for a built-in provider", async () => {
    const { errors, container } = await mountPanel(true, undefined, (settings) => {
      aiAssistantMountApi.tauriRuntime = true;
      settings.aiConfigs = [
        {
          id: "builtin-default",
          name: "DeepSeek",
          provider: "deepseek",
          apiKey: "test-key",
          authMethod: "api-key",
          endpoint: "https://api.deepseek.com",
          model: "deepseek-chat",
          apiStyle: "completions",
          isDefault: true,
        },
      ];
      settings.activeModel = { configId: "builtin-default", modelId: "deepseek-chat" };
    });

    const trigger = container.querySelector<HTMLButtonElement>(".ai-skills-selector-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(false);
    expect(trigger!.getAttribute("aria-label")).toBe(i18n.global.t("ai.skillsEntry"));
    expect(trigger!.getAttribute("title")).toBe(i18n.global.t("ai.skillsEntry"));
    expect(errors.map(String)).toEqual([]);
  });

  it("allows deleting manually entered AI models from the model selector popover", async () => {
    let currentSettings: any;
    const { errors, container } = await mountPanel(true, undefined, (settings) => {
      aiAssistantMountApi.tauriRuntime = true;
      currentSettings = settings;
      settings.aiConfigs = [
        {
          id: "cli-default",
          name: "Claude Code",
          provider: "claude-code-cli",
          apiKey: "",
          authMethod: "api-key",
          endpoint: "",
          model: "default",
          models: [{ name: "my-custom-model" }],
          apiStyle: "completions",
          isDefault: true,
        },
      ];
      settings.activeModel = { configId: "cli-default", modelId: "my-custom-model" };
    });

    const trigger = container.querySelector<HTMLButtonElement>(".ai-model-selector-trigger");
    expect(trigger).not.toBeNull();
    trigger!.click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const popover = container.querySelector('[data-slot="popover-content"]');
    expect(popover).not.toBeNull();

    // Default model should not have delete button
    expect(popover!.querySelector('[data-remove-model="default"]')).toBeNull();

    // Manually added model should have delete button
    const deleteButton = popover!.querySelector<HTMLButtonElement>('[data-remove-model="my-custom-model"]');
    expect(deleteButton).not.toBeNull();

    deleteButton!.click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Config should have model removed
    expect(currentSettings.aiConfigs[0].models).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  // These states settle through requestAnimationFrame plus async measurement, and the component
  // measures asynchronously, so they can lag the DOM. Budget by event-loop turns rather than
  // wall-clock: a CI worker's event loop can stall for seconds behind another worker's module
  // transforms (see `vitest.config.ts`), and a time-based budget trips in that window even though
  // the component is still progressing.
  async function waitForSettled(what: string, settled: () => boolean, diagnose: () => string): Promise<void> {
    for (let turn = 0; turn < 500; turn += 1) {
      if (settled()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (settled()) return;
    throw new Error(`${what} did not settle in time: ${diagnose()}`);
  }

  function configureDeepseekModel(settings: ReturnType<typeof useSettingsStore>): void {
    settings.aiConfigs = [
      {
        id: "deepseek-default",
        name: "DeepSeek",
        provider: "deepseek",
        apiKey: "test-key",
        authMethod: "api-key",
        endpoint: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiStyle: "completions",
        isDefault: true,
      },
    ];
    settings.activeModel = { configId: "deepseek-default", modelId: "deepseek-chat" };
  }

  it("wires panel size handling before the async mount bootstrap resolves", async () => {
    const resizeObservers = stubResizeObserver();
    aiAssistantMountApi.codeHighlighterDelayMs = 1000;

    const { errors, container } = await mountPanel(true, undefined, configureDeepseekModel);

    const panel = container.querySelector<HTMLElement>(".ai-prompt-context-container");
    expect(panel).not.toBeNull();
    // The bootstrap is still pending here, so the panel can only be observed if the wiring runs
    // synchronously: a drag or window resize during the bootstrap must not be dropped.
    expect(resizeObservers.some((observer) => observer.targets.includes(panel!))).toBe(true);
    expect(errors.map(String)).toEqual([]);
  });

  it("progressively compacts and expands composer controls while the AI panel is dragged", async () => {
    const resizeObservers = stubResizeObserver();
    const { errors, container } = await mountPanel(true, undefined, configureDeepseekModel);

    const panel = container.querySelector<HTMLElement>(".ai-prompt-context-container")!;
    const contextRow = container.querySelector<HTMLElement>("[data-ai-composer-context-row]")!;
    const actionRow = container.querySelector<HTMLElement>("[data-ai-composer-actions]")!;
    // Size handling is wired synchronously, so the panel is already observed here; driving a
    // resize must never be a no-op that leaves the compact classes unset.
    expect(resizeObservers.some((observer) => observer.targets.includes(panel))).toBe(true);
    // Other subtrees also build ResizeObservers; drive the one that watches this panel.
    const panelObserver = resizeObservers.find((observer) => observer.targets.includes(panel))!;
    const compactState = () => `context="${contextRow.className}" actions="${actionRow.className}"`;
    let panelWidth = 300;
    let contextClientWidth = 280;
    let contextScrollWidth = 320;
    let actionClientWidth = 280;
    let actionFullScrollWidth = 320;
    let actionModelCompactScrollWidth = 280;
    Object.defineProperty(panel, "clientWidth", { configurable: true, get: () => panelWidth });
    Object.defineProperty(contextRow, "clientWidth", { configurable: true, get: () => contextClientWidth });
    Object.defineProperty(contextRow, "scrollWidth", { configurable: true, get: () => contextScrollWidth });
    Object.defineProperty(actionRow, "clientWidth", { configurable: true, get: () => actionClientWidth });
    Object.defineProperty(actionRow, "scrollWidth", {
      configurable: true,
      get: () => (actionRow.classList.contains("ai-prompt-action-row--model-compact") ? actionModelCompactScrollWidth : actionFullScrollWidth),
    });

    beginPanelResize();
    panelObserver.callback([{ target: panel, contentRect: { width: panelWidth } } as ResizeObserverEntry], panelObserver as unknown as ResizeObserver);
    await waitForSettled("composer compact state", () => contextRow.classList.contains("ai-prompt-context-row--compact") && actionRow.classList.contains("ai-prompt-action-row--model-compact") && !actionRow.classList.contains("ai-prompt-action-row--mode-compact"), compactState);

    expect(contextRow.classList.contains("ai-prompt-context-row--compact")).toBe(true);
    expect(actionRow.classList.contains("ai-prompt-action-row--model-compact")).toBe(true);
    expect(actionRow.classList.contains("ai-prompt-action-row--mode-compact")).toBe(false);

    panelWidth = 240;
    actionClientWidth = 220;
    actionModelCompactScrollWidth = 250;
    panelObserver.callback([{ target: panel, contentRect: { width: panelWidth } } as ResizeObserverEntry], panelObserver as unknown as ResizeObserver);
    await waitForSettled("composer compact state", () => actionRow.classList.contains("ai-prompt-action-row--model-compact") && actionRow.classList.contains("ai-prompt-action-row--mode-compact"), compactState);
    expect(actionRow.classList.contains("ai-prompt-action-row--model-compact")).toBe(true);
    expect(actionRow.classList.contains("ai-prompt-action-row--mode-compact")).toBe(true);

    panelWidth = 300;
    actionClientWidth = 280;
    actionModelCompactScrollWidth = 280;
    panelObserver.callback([{ target: panel, contentRect: { width: panelWidth } } as ResizeObserverEntry], panelObserver as unknown as ResizeObserver);
    await waitForSettled("composer compact state", () => actionRow.classList.contains("ai-prompt-action-row--model-compact") && !actionRow.classList.contains("ai-prompt-action-row--mode-compact"), compactState);
    expect(actionRow.classList.contains("ai-prompt-action-row--model-compact")).toBe(true);
    expect(actionRow.classList.contains("ai-prompt-action-row--mode-compact")).toBe(false);

    panelWidth = 420;
    contextClientWidth = 400;
    contextScrollWidth = 400;
    actionClientWidth = 400;
    actionFullScrollWidth = 400;
    actionModelCompactScrollWidth = 400;
    panelObserver.callback([{ target: panel, contentRect: { width: panelWidth } } as ResizeObserverEntry], panelObserver as unknown as ResizeObserver);
    await waitForSettled("composer compact state", () => !contextRow.classList.contains("ai-prompt-context-row--compact") && !actionRow.classList.contains("ai-prompt-action-row--model-compact") && !actionRow.classList.contains("ai-prompt-action-row--mode-compact"), compactState);
    expect(contextRow.classList.contains("ai-prompt-context-row--compact")).toBe(false);
    expect(actionRow.classList.contains("ai-prompt-action-row--model-compact")).toBe(false);
    expect(actionRow.classList.contains("ai-prompt-action-row--mode-compact")).toBe(false);

    endPanelResize();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(contextRow.classList.contains("ai-prompt-context-row--compact")).toBe(false);
    expect(actionRow.classList.contains("ai-prompt-action-row--model-compact")).toBe(false);
    expect(actionRow.classList.contains("ai-prompt-action-row--mode-compact")).toBe(false);
    expect(errors.map(String)).toEqual([]);
    // The turn budget above can take a while on a contended CI worker; keep the diagnostic
    // error reachable instead of tripping the default 10s test timeout first.
  }, 30_000);

  it.each(["plugin", "etcd"] as const)("hides database and schema selectors for %s connections", async (dbType) => {
    const { errors, container } = await mountPanel(true, { id: "connection", name: "Connection", db_type: dbType, plugin_id: dbType === "plugin" ? "sample.plugin" : undefined, host: "localhost", port: 22, username: "", password: "" });
    expect(errors.map(String)).toEqual([]);
    const row = container.querySelector("[data-ai-composer-context-row]");
    expect(row?.textContent).toContain("Connection");
    expect(row?.textContent).not.toContain(i18n.global.t("editor.selectDatabase"));
    expect(row?.classList.contains("ai-prompt-context-row--schema")).toBe(false);
  });

  it("keeps database and schema selectors for PostgreSQL", async () => {
    const { errors, container } = await mountPanel(true, { id: "postgres", name: "PostgreSQL", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "" });
    expect(errors.map(String)).toEqual([]);
    const row = container.querySelector("[data-ai-composer-context-row]");
    expect(row?.textContent).toContain(i18n.global.t("editor.selectDatabase"));
    expect(row?.classList.contains("ai-prompt-context-row--schema")).toBe(true);
    const databaseTrigger = container.querySelector<HTMLButtonElement>(".ai-database-selector-trigger");
    expect(databaseTrigger?.getAttribute("aria-label")).toBeTruthy();
    expect(databaseTrigger?.querySelector(".ai-database-selector-icon")).not.toBeNull();
  });

  // #10058 R4/R5: the selection becomes a removable chip and the input box stays
  // empty for the user's own request — but an empty box plus a chip must still be
  // submittable, which is why every `contextItemCount` site had to learn about it.
  it("shows an editor selection as a submittable chip instead of prefilling the composer", async () => {
    const { errors, container, panelRef } = await mountPanel(true, { id: "postgres", name: "PostgreSQL", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "", database: "app" }, (settings) => {
      settings.aiConfigs = [
        {
          id: "custom",
          name: "Custom",
          provider: "openai-compatible",
          apiKey: "test-key",
          authMethod: "api-key",
          endpoint: "https://example.com/v1",
          model: "test-model",
          apiStyle: "completions",
          isDefault: true,
        },
      ];
      settings.activeModel = { configId: "custom", modelId: "test-model" };
    });

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: [{ source: "editor", label: "query-1", content: "select * from orders" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text");
    expect(textarea?.value).toBe("");
    expect(container.querySelector("[data-ai-selection-chips]")?.textContent).toContain("query-1");
    const sendButton = Array.from(container.querySelectorAll<HTMLButtonElement>(".ai-prompt-send-control")).find((button) => !button.classList.contains("ai-prompt-queue-control"));
    expect(sendButton?.disabled).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });

  it("leaves the composer unbound when the selection's connection is gone", async () => {
    const { container, panelRef } = await mountPanel(true, { id: "postgres", name: "PostgreSQL", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "" });

    // The toast is a global singleton, so clear it: the assertion below must
    // only be satisfiable by this trigger.
    useToast().dismissToast();
    useToast().message.value = "";

    // The editor tab outlives its connection; the request must not inherit the
    // ambient one silently (R6), so the send stays disabled until the user picks.
    panelRef.value!.openExternalContext({
      target: null,
      selections: [{ source: "editor", label: "query-1", content: "select 1" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(container.querySelector("[data-ai-selection-chips]")?.textContent).toContain("query-1");
    const sendButton = Array.from(container.querySelectorAll<HTMLButtonElement>(".ai-prompt-send-control")).find((button) => !button.classList.contains("ai-prompt-queue-control"));
    expect(sendButton?.disabled).toBe(true);
    // Degrading silently would leave the user typing into a box that cannot
    // send: the panel has to say why (R6). The toast host lives in App.vue, so
    // this asserts the message the panel publishes, localized.
    expect(useToast().visible.value).toBe(true);
    expect(useToast().message.value).toBe(i18n.global.t("ai.externalTargetUnavailable"));
  });

  // The three entries outside the panel (#10058 R1/R3) all land here, so these
  // drive the real component: the pure `resolveExternalSendTarget` cannot show
  // whether the chosen binding was applied *before* the request left, and a
  // selection chip that renders is worthless if the send drops it.
  const POSTGRES: ConnectionConfig = { id: "postgres", name: "PostgreSQL", db_type: "postgres", host: "localhost", port: 5432, username: "", password: "", database: "app" };
  const CONN_A: ConnectionConfig = { id: "conn-a", name: "ConnA", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "", database: "db_a" };
  /** A plugin connection the user opened for their own terminal work (#13978). */
  const SSH_PLUGIN: ConnectionConfig = { id: "ssh-1", name: "middleware", db_type: "plugin", plugin_id: "sample.plugin", host: "localhost", port: 22, username: "", password: "" };

  function configureAiPanel(settings: ReturnType<typeof useSettingsStore>) {
    settings.aiConfigs = [
      {
        id: "custom",
        name: "Custom",
        provider: "openai-compatible",
        apiKey: "test-key",
        authMethod: "api-key",
        endpoint: "https://example.com/v1",
        model: "test-model",
        apiStyle: "completions",
        isDefault: true,
      },
    ];
    settings.activeModel = { configId: "custom", modelId: "test-model" };
  }

  function storedConversation(overrides: Record<string, unknown> = {}) {
    return {
      id: "conv-a",
      title: "Chat A",
      connectionName: "ConnA",
      connectionId: "conn-a",
      database: "db_a",
      messages: [{ role: "user", content: "previous question" }],
      createdAt: "2026-09-27T00:00:00.000Z",
      updatedAt: "2026-09-27T00:00:00.000Z",
      ...overrides,
    };
  }

  function sendControl(container: HTMLElement): HTMLButtonElement {
    return Array.from(container.querySelectorAll<HTMLButtonElement>(".ai-prompt-send-control")).find((button) => !button.classList.contains("ai-prompt-queue-control"))!;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it.each(["mysql", "postgres"] as const)("sends from a detached %s editor without recovering the main window's runs and cancels before closing", async (dbType) => {
    aiAssistantMountApi.tauriRuntime = true;
    aiAssistantMountApi.detachedWindow = true;
    aiAssistantMountApi.conversations = [storedConversation()];
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      onEvent({ type: "text_delta", delta: "Partial response" });
      await pending;
      onEvent({ type: "text_delta", delta: "Stale response" });
      return "Stale response";
    };
    const connection = { ...CONN_A, db_type: dbType };
    const { container, errors, panelRef } = await mountPanel(true, connection, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    panelRef.value!.openExternalContext({ target: { connectionId: connection.id, database: "db_a", schema: "public" }, selections: [{ source: "editor", content: "SELECT * FROM orders;" }] });
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(1));
    const input = aiAssistantMountApi.runAgentStreamInputs[0] as AiRequestInput;
    expect(input.context).toMatchObject({ connectionId: connection.id, database: "db_a", schema: dbType === "postgres" ? "public" : undefined, selections: [expect.objectContaining({ content: "SELECT * FROM orders;" })] });
    expect(aiAssistantMountApi.loadAiRuns).not.toHaveBeenCalled();
    expect(JSON.stringify(aiAssistantMountApi.runAgentStreamHistories)).not.toContain("previous question");
    await panelRef.value!.prepareForWindowClose();
    expect(aiAssistantMountApi.aiCancelStream).toHaveBeenCalledOnce();
    expect(JSON.stringify(aiAssistantMountApi.savedConversations)).toContain("Partial response");
    finish();
    await settle();
    expect(container.textContent).not.toContain("Stale response");
    expect(errors).toEqual([]);
  });

  it("offers continuation outside a truncated code block and preserves the unsent draft", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ assistantMode: "ask", assistantAction: "general" })];
    const partial = "```sql\nSELECT * FROM orders WHERE";
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      onEvent({ type: "text_delta", delta: partial });
      onEvent({ type: "output_truncated" });
      onEvent({ type: "agent_end" });
      return partial;
    };
    const { container, errors, panelRef } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    const prompt = container.querySelector<HTMLTextAreaElement>("textarea")!;
    prompt.value = "Generate a query";
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>("[data-ai-continue-generation]")?.disabled).toBe(false));
    const notice = container.querySelector("[data-ai-output-truncated]")!;
    expect(notice.textContent).toContain(i18n.global.t("ai.outputTruncated"));
    expect(notice.closest(".ai-code-block")).toBeNull();
    expect(container.querySelector(".ai-code-block")?.textContent).not.toContain(i18n.global.t("ai.outputTruncated"));
    const stored = aiAssistantMountApi.savedConversations.at(-1) as { messages: Array<{ content: string; kind?: string }> };
    expect(stored.messages.at(-1)).toMatchObject({ content: partial, kind: "outputTruncated" });

    // Stage an unrelated draft and selection; the continuation must send neither.
    panelRef.value!.openExternalContext({
      target: { connectionId: "conn-a", database: "db_a" },
      selections: [{ source: "editor", label: "unsent.sql", content: "SELECT secret FROM unsent" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();
    prompt.value = "Keep this draft";
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      await pending;
      onEvent({ type: "text_delta", delta: " id = 1;" });
      onEvent({ type: "agent_end" });
      return " id = 1;";
    };
    const button = container.querySelector<HTMLButtonElement>("[data-ai-continue-generation]")!;
    button.click();
    button.click();
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(2));
    const input = aiAssistantMountApi.runAgentStreamInputs[1] as AiRequestInput;
    expect(input.instruction).toBe(i18n.global.t("ai.continueGenerationPrompt"));
    expect(input.mode).toBe("ask");
    expect(input.allowWriteSql).toBe(false);
    expect(input.context.connectionId).toBe("conn-a");
    expect(input.context.database).toBe("db_a");
    expect(input.context.selections).toBeUndefined();
    expect(aiAssistantMountApi.runAgentStreamHistories[1]).toContainEqual({ role: "assistant", content: partial });
    expect(JSON.stringify(aiAssistantMountApi.runAgentStreamHistories[1])).not.toContain(i18n.global.t("ai.outputTruncated"));
    expect(prompt.value).toBe("Keep this draft");
    expect(container.querySelector("[data-ai-selection-chips]")?.textContent).toContain("unsent.sql");
    finish();
    await vi.waitFor(() => expect(container.querySelector("[data-ai-continue-generation]")).toBeNull());
    expect(errors.map(String)).toEqual([]);
  });

  it("restores the continuation button from a saved truncated reply, including an empty answer", async () => {
    aiAssistantMountApi.conversations = [
      storedConversation({
        assistantMode: "ask",
        assistantAction: "general",
        messages: [
          { role: "user", content: "previous question" },
          { role: "assistant", content: "", kind: "outputTruncated" },
        ],
      }),
    ];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    await vi.waitFor(() => expect(container.querySelector("[data-ai-continue-generation]")).not.toBeNull());
    expect(container.querySelector("[data-ai-output-truncated]")?.textContent).toContain(i18n.global.t("ai.outputTruncated"));
    container.querySelector<HTMLButtonElement>("[data-ai-continue-generation]")!.click();
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(1));
    expect(aiAssistantMountApi.runAgentStreamHistories[0]).toEqual([{ role: "user", content: "previous question" }]);
    expect(errors.map(String)).toEqual([]);
  });

  // #12075 review: a draft can never be reopened, so its picker selection must not
  // travel into a conversation opened from the list. The leak only surfaced one
  // step later — reopening that conversation showed the abandoned draft's pick
  // instead of the value it had recorded.
  it("does not hand an abandoned draft's picker selection to a conversation opened from the list", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-b", connectionId: "", database: "", connectionName: "", assistantMode: "ask", assistantAction: "optimize" }), storedConversation({ id: "conv-c", connectionId: "", database: "", connectionName: "" })];
    const { errors, container, panelRef } = await mountPanel(true, undefined, (settings) => {
      configureAiPanel(settings);
      // Nothing is restored, so the panel opens on a draft (conversationId "").
      settings.restoreLastConversation = false;
    });
    expect(errors.map(String)).toEqual([]);

    const modeTrigger = () => container.querySelector<HTMLButtonElement>(".ai-mode-action-trigger")!;
    // Pick Agent on the draft. It has no id yet, so nothing may be persisted.
    modeTrigger().click();
    await settle();
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find((button) => button.textContent?.trim() === i18n.global.t("ai.modes.agent"))!
      .click();
    await settle();
    expect(modeTrigger().textContent).toContain(i18n.global.t("ai.modes.agent"));
    expect(aiAssistantMountApi.savedConversations).toEqual([]);

    // Open a stored conversation, leave it, and come back to it.
    panelRef.value!.selectConversationById("conv-b");
    await settle();
    expect(modeTrigger().textContent).toContain(i18n.global.t("ai.actions.optimize"));
    panelRef.value!.selectConversationById("conv-c");
    await settle();
    panelRef.value!.selectConversationById("conv-b");
    await settle();

    // B still shows what B recorded: the abandoned draft's Agent pick is gone.
    expect(modeTrigger().textContent).toContain(i18n.global.t("ai.actions.optimize"));
    expect(modeTrigger().textContent).not.toContain(i18n.global.t("ai.modes.agent"));
    expect(aiAssistantMountApi.savedConversations).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  // #12075: a capability that comes back must restore the conversation's own
  // recording. The app's connections load after the panel opens, so a plugin
  // conversation can legitimately be on screen with no resolvable connection and
  // has to recover Agent mode once the connection is there. A one-way downgrade
  // stranded it on Ask, and `send()` reads the shown mode — so an Agent
  // conversation would keep sending as Ask for the rest of the session.
  it("restores a plugin conversation's recorded Agent mode when its connection becomes available", async () => {
    aiAssistantMountApi.conversations = [
      storedConversation({
        id: "conv-plugin",
        connectionId: "postgres",
        connectionName: "PostgreSQL",
        assistantMode: "agent",
        assistantAction: "general",
        pluginContext: { pluginId: "sample.plugin", pluginName: "Sample", title: "Cluster", capturedAt: "2026-09-27T00:00:00.000Z", data: { connectionId: "postgres" } },
      }),
    ];
    // No connection registered yet: the panel opens before the connections load.
    const { errors, container, pinia } = await mountPanel(true, undefined, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    await settle();
    const modeTrigger = () => container.querySelector<HTMLButtonElement>(".ai-mode-action-trigger")!;
    // Degraded: without a connection this plugin conversation cannot offer Agent.
    expect(modeTrigger().textContent).toContain(i18n.global.t("ai.modes.ask"));

    useConnectionStore(pinia).connections = [POSTGRES];
    await settle();

    // The connection arrived: the recorded Agent mode comes back on its own.
    expect(modeTrigger().textContent).toContain(i18n.global.t("ai.modes.agent"));
    expect(errors.map(String)).toEqual([]);
  });

  // #13978: opening a plugin connection is not consent. The run's plugin tools are
  // limited to the connections the conversation attached, so the control is the
  // only way an SSH terminal's tools can reach the model.
  it("hides the plugin tools control when no plugin connection is open or attached", async () => {
    const { container, errors } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.defaultAiMode = "agent";
    });
    await settle();
    expect(container.querySelector(".ai-mode-action-trigger")?.textContent).toContain(i18n.global.t("ai.modes.agent"));
    expect(container.querySelector(".ai-plugin-tools-trigger")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("hides the plugin tools control in ask mode", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "ask";
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();
    // Ask mode never receives plugin tools, so the control would only mislead.
    expect(container.querySelector(".ai-plugin-tools-trigger")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("reveals the plugin tools control after the plugin is enabled and its connection opens", async () => {
    // Mounted with an empty catalog and no attachments: the control is hidden.
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
      },
      undefined,
      [SSH_PLUGIN],
    );
    await settle();
    expect(container.querySelector(".ai-plugin-tools-trigger")).toBeNull();

    // The user enables the plugin's built-in AI tools, then opens its connection.
    // Opening reloads the catalog, so the control appears without a remount.
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await vi.waitFor(() => expect(container.querySelector(".ai-plugin-tools-trigger")).not.toBeNull());
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps a toggle made while the first save of a new chat is in flight", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    const popoverOpen = () => !!container.querySelector('[data-slot="popover-content"]');
    const openPopover = async () => {
      if (!popoverOpen()) trigger()!.click();
      await settle();
    };
    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));

    // Attach in the draft, then send: the first snapshot carries the attachment.
    await openPopover();
    await vi.waitFor(() => expect(row()).toBeDefined());
    row()!.click();
    await settle();
    aiAssistantMountApi.deferNextConversationSave = true;
    await sendPrompt(container, "check memory");
    await vi.waitFor(() => expect(aiAssistantMountApi.savedConversations.at(-1) as unknown as { pluginConnectionIds?: string[] }).toMatchObject({ pluginConnectionIds: [SSH_PLUGIN.id] }));
    expect(aiAssistantMountApi.deferredSaveResolvers).toHaveLength(1);

    // Detach while that first save is still pending.
    await openPopover();
    await vi.waitFor(() => expect(row()).toBeDefined());
    row()!.click();
    await settle();

    // The stale snapshot resolves last. The repair must patch only the
    // attachment column (never re-save the older transcript), and neither the
    // record nor the next request may bring the attachment back.
    const updatesBeforeResolve = aiAssistantMountApi.pluginConnectionUpdates.length;
    aiAssistantMountApi.deferredSaveResolvers.shift()!();
    await vi.waitFor(() => expect(aiAssistantMountApi.pluginConnectionUpdates.length).toBeGreaterThan(updatesBeforeResolve));
    expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)).toEqual({ conversationId: expect.any(String), pluginConnectionIds: [] });
    expect(trigger()!.querySelector(".ai-plugin-tools-count")).toBeNull();
    expect(trigger()!.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsNoneTitle"));

    await settle();
    await sendPrompt(container, "check memory again");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  it("hides the web search toggle when global web search is disabled", async () => {
    const { container } = await mountPanel(true, POSTGRES, configureDeepseekModel);
    await settle();
    expect(container.querySelector(".ai-web-search-toggle")).toBeNull();
  });

  it("passes the per-run web search opt-in only after the globe toggle is switched on", async () => {
    aiAssistantMountApi.webSearchStatus = {
      enabled: true,
      configured: true,
      usable: true,
      activeProvider: "tavily",
    };
    const { container, errors } = await mountPanel(true, POSTGRES, configureDeepseekModel);
    const toggle = () => container.querySelector<HTMLButtonElement>(".ai-web-search-toggle");
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.getAttribute("aria-pressed")).toBe("false");

    await sendPrompt(container, "explain postgres indexes");
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs.length).toBeGreaterThan(0));
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);

    await settle();
    toggle()!.click();
    await settle();
    expect(toggle()!.getAttribute("aria-pressed")).toBe("true");

    await sendPrompt(container, "postgres gin index documentation");
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs.length).toBeGreaterThan(1));
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(true);
    // The toggle authorizes one message only and resets after send.
    await vi.waitFor(() => expect(toggle()!.getAttribute("aria-pressed")).toBe("false"));

    await sendPrompt(container, "postgres gist index documentation");
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs.length).toBeGreaterThan(2));
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).webSearchEnabled).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps an attachment added while the first save of a new chat is in flight", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));

    // Send first: the first snapshot carries no attachments and is deferred.
    aiAssistantMountApi.deferNextConversationSave = true;
    await sendPrompt(container, "check memory");
    await vi.waitFor(() => expect(aiAssistantMountApi.deferredSaveResolvers).toHaveLength(1));

    // Attach while that save is pending.
    trigger()!.click();
    await settle();
    await vi.waitFor(() => expect(row()).toBeDefined());
    row()!.click();
    await settle();

    // The stale empty snapshot resolves last; the repair patches only the
    // attachment column, so the attachment survives in the record, the UI and
    // the next request.
    const updatesBeforeResolve = aiAssistantMountApi.pluginConnectionUpdates.length;
    aiAssistantMountApi.deferredSaveResolvers.shift()!();
    await vi.waitFor(() => expect(aiAssistantMountApi.pluginConnectionUpdates.length).toBeGreaterThan(updatesBeforeResolve));
    expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)).toEqual({ conversationId: expect.any(String), pluginConnectionIds: [SSH_PLUGIN.id] });
    expect(trigger()!.querySelector(".ai-plugin-tools-count")?.textContent?.trim()).toBe("1");

    await settle();
    await sendPrompt(container, "check memory again");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([SSH_PLUGIN.id]);
    expect(errors.map(String)).toEqual([]);
  });

  it("serializes attachment patches so the last click wins", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-order", connectionId: "postgres", connectionName: "PostgreSQL", database: "app" })];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));
    trigger()!.click();
    await settle();
    await vi.waitFor(() => expect(row()).toBeDefined());

    // Attach, then detach before the first patch resolves: the detach must queue
    // behind it, so the database can never end on the earlier attach.
    aiAssistantMountApi.deferNextPluginConnectionUpdate = true;
    row()!.click();
    await settle();
    row()!.click();
    await settle();
    expect(aiAssistantMountApi.pluginConnectionUpdates.map((update) => update.pluginConnectionIds)).toEqual([[SSH_PLUGIN.id]]);

    aiAssistantMountApi.deferredPluginUpdateResolvers.shift()!();
    await vi.waitFor(() => expect(aiAssistantMountApi.pluginConnectionUpdates.map((update) => update.pluginConnectionIds)).toEqual([[SSH_PLUGIN.id], []]));
    expect(aiAssistantMountApi.pluginConnectionUpdates.every((update) => update.conversationId === "conv-order")).toBe(true);
    expect(trigger()!.querySelector(".ai-plugin-tools-count")).toBeNull();

    await settle();
    await sendPrompt(container, "check memory");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  it("shares live attachments across panel instances after a background reopen", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-shared", connectionId: "postgres", connectionName: "PostgreSQL", database: "app", pluginConnectionIds: [SSH_PLUGIN.id] })];
    const first = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(first.pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const firstTrigger = () => first.container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    const row = () => Array.from(first.container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));
    expect(firstTrigger()!.querySelector(".ai-plugin-tools-count")?.textContent?.trim()).toBe("1");
    firstTrigger()!.click();
    await settle();
    await vi.waitFor(() => expect(row()).toBeDefined());
    row()!.click();
    await settle();
    expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)?.pluginConnectionIds).toEqual([]);
    first.unmount();

    // A reopened panel (as after a background run) loads the same stale record.
    // The live attachment state is shared, so the revoked attachment stays gone.
    const second = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(second.pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();
    const secondTrigger = second.container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    expect(secondTrigger?.querySelector(".ai-plugin-tools-count")).toBeNull();
    await sendPrompt(second.container, "check memory");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([]);
    expect([...first.errors, ...second.errors].map(String)).toEqual([]);
  });

  it("tells the user when an attachment change cannot be saved", async () => {
    useToast().dismissToast();
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-save-fail", connectionId: "postgres", connectionName: "PostgreSQL", database: "app", pluginConnectionIds: [SSH_PLUGIN.id] })];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));
    trigger()!.click();
    await settle();
    await vi.waitFor(() => expect(row()).toBeDefined());

    // The detach is applied in memory but cannot be saved: the user must know.
    aiAssistantMountApi.failNextPluginConnectionUpdate = true;
    row()!.click();
    await settle();
    expect(useToast().visible.value).toBe(true);
    expect(useToast().message.value).toBe(i18n.global.t("ai.pluginToolsSaveFailed", { message: "db write failed" }));
    expect(trigger()!.querySelector(".ai-plugin-tools-count")).toBeNull();

    // The in-memory choice still drives the next request, and a later change
    // reaches disk again (the failed write did not poison the chain).
    await sendPrompt(container, "check memory");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([]);
    if (!container.querySelector('[data-slot="popover-content"]')) trigger()!.click();
    await settle();
    await vi.waitFor(() => expect(row()).toBeDefined());
    row()!.click();
    await settle();
    await vi.waitFor(() => expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)?.pluginConnectionIds).toEqual([SSH_PLUGIN.id]));
    await settle();
    await sendPrompt(container, "check memory again");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([SSH_PLUGIN.id]);
    expect(errors.map(String)).toEqual([]);
    useToast().dismissToast();
  });

  it("reports a failed repair after a stale snapshot lands", async () => {
    useToast().dismissToast();
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-repair-fail", connectionId: "postgres", connectionName: "PostgreSQL", database: "app", pluginConnectionIds: [SSH_PLUGIN.id] })];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));
    trigger()!.click();
    await settle();
    await vi.waitFor(() => expect(row()).toBeDefined());

    // A snapshot carrying the attachment is built and its save is deferred.
    aiAssistantMountApi.deferNextConversationSave = true;
    await sendPrompt(container, "check memory");
    await vi.waitFor(() => expect(aiAssistantMountApi.deferredSaveResolvers).toHaveLength(1));

    // The user revokes it while that snapshot is in flight; the revocation saves.
    row()!.click();
    await settle();
    expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)?.pluginConnectionIds).toEqual([]);

    // The stale snapshot lands, and its repair write fails once.
    aiAssistantMountApi.failNextPluginConnectionUpdate = true;
    aiAssistantMountApi.deferredSaveResolvers.shift()!();
    await settle();
    expect(useToast().visible.value).toBe(true);
    expect(useToast().message.value).toContain("db write failed");

    // The automatic retry re-applies the live list, so disk and UI converge.
    await vi.waitFor(() => expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)?.pluginConnectionIds).toEqual([]));
    expect(trigger()!.querySelector(".ai-plugin-tools-count")).toBeNull();
    expect(errors.map(String)).toEqual([]);
    useToast().dismissToast();
  });

  it("shows which attached connections exceed the backend's 8-connection cap", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    const pluginConnections: ConnectionConfig[] = Array.from({ length: 9 }, (_, index) => ({
      id: `ssh-${index}`,
      name: `c${index}`,
      db_type: "plugin",
      plugin_id: "sample.plugin",
      host: "localhost",
      port: 22,
      username: "",
      password: "",
    }));
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-cap", connectionId: "postgres", connectionName: "PostgreSQL", database: "app", pluginConnectionIds: pluginConnections.map((connection) => connection.id) })];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      pluginConnections,
    );
    const connectionStore = useConnectionStore(pinia);
    for (const connection of pluginConnections) connectionStore.connectedIds.add(connection.id);
    await settle();

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    // Nine attached, but the backend only keeps eight: the badge and label say so.
    expect(trigger()!.querySelector(".ai-plugin-tools-count")?.textContent?.trim()).toBe("8");
    expect(trigger()!.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsSelectedTitle", { names: "c0, c1, c2, c3, c4, c5, c6, c7" }));

    trigger()!.click();
    await settle();
    await vi.waitFor(() => expect(container.querySelector("[data-ai-plugin-tools-overflow]")).not.toBeNull());
    expect(container.querySelector("[data-ai-plugin-tools-overflow]")?.textContent).toContain("c8");

    // Closing one effective connection lets the capped one take its place.
    connectionStore.connectedIds.delete("ssh-0");
    await settle();
    expect(trigger()!.querySelector(".ai-plugin-tools-count")?.textContent?.trim()).toBe("8");
    expect(trigger()!.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsSelectedTitle", { names: "c1, c2, c3, c4, c5, c6, c7, c8" }));
    expect(container.querySelector("[data-ai-plugin-tools-overflow]")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps saved plugin attachments when a queued run is recovered", async () => {
    aiAssistantMountApi.tauriRuntime = true;
    aiAssistantMountApi.conversations = [
      storedConversation({
        id: "conv-recover",
        connectionId: "postgres",
        connectionName: "PostgreSQL",
        database: "app",
        pluginConnectionIds: [SSH_PLUGIN.id],
        messages: [{ role: "user", content: "unsent question" }],
      }),
    ];
    aiAssistantMountApi.runs = [
      {
        runId: "run-recover",
        conversationId: "conv-recover",
        sessionIds: [],
        status: "queued",
        connectionId: "postgres",
        database: "app",
        fifoCategory: "normal_send",
        maxSeq: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    const { errors } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    await settle();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedRunStates.length).toBeGreaterThan(0));
    // Recovery rewrites the whole record; the user's explicit attachment must
    // ride along or the recovered draft silently loses its plugin tools.
    const recovered = aiAssistantMountApi.savedRunStates.at(-1)!.conversation as { pluginConnectionIds?: string[] };
    expect(recovered.pluginConnectionIds).toEqual([SSH_PLUGIN.id]);
    expect(errors.map(String)).toEqual([]);
  });

  it("attaches an open plugin connection, persists it, and freezes it into the send", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.installedPlugins = [{ manifest: { id: "sample.plugin", name: "Sample", drivers: [] }, compatibility: { compatible: true } }];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-ssh", connectionId: "postgres", connectionName: "PostgreSQL", database: "app" })];
    const { container, errors, pinia } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    const connectionStore = useConnectionStore(pinia);
    connectionStore.connectedIds.add(SSH_PLUGIN.id);
    await settle();

    // Nothing is attached yet, so the run carries an empty allow-list.
    await sendPrompt(container, "check memory");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([]);

    const trigger = () => container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    expect(trigger()).not.toBeNull();
    expect(trigger()!.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsNoneTitle"));
    trigger()!.click();
    await settle();

    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));
    await vi.waitFor(() => expect(row()).toBeDefined());
    expect(row()!.getAttribute("aria-pressed")).toBe("false");
    row()!.click();
    await settle();

    expect(row()!.getAttribute("aria-pressed")).toBe("true");
    expect(trigger()!.querySelector(".ai-plugin-tools-count")?.textContent?.trim()).toBe("1");
    expect(trigger()!.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsSelectedTitle", { names: SSH_PLUGIN.name }));
    // The attached connection is visible as an extra target in the target row,
    // not hidden behind the generic entry label.
    expect(trigger()!.textContent).toContain(SSH_PLUGIN.name);
    // A toggle reaches disk immediately as a targeted attachment patch: the
    // transcript is never re-saved from this path.
    await vi.waitFor(() => expect(aiAssistantMountApi.pluginConnectionUpdates.at(-1)).toEqual({ conversationId: "conv-ssh", pluginConnectionIds: [SSH_PLUGIN.id] }));

    await sendPrompt(container, "check memory again");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([SSH_PLUGIN.id]);
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps a closed stored attachment visible but inactive", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-ssh", connectionId: "postgres", connectionName: "PostgreSQL", database: "app", pluginConnectionIds: [SSH_PLUGIN.id] })];
    const { container, errors } = await mountPanel(
      true,
      POSTGRES,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
        settings.restoreLastConversation = true;
      },
      undefined,
      [SSH_PLUGIN],
    );
    await settle();

    // The selection stays visible (so it can be removed) but contributes nothing.
    const trigger = container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    expect(trigger?.querySelector(".ai-plugin-tools-count")).toBeNull();
    expect(trigger?.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsNoneTitle"));

    // …and the row is reachable, marked inactive, so the stale selection can be
    // detached instead of becoming an unreachable stored value.
    trigger!.click();
    await settle();
    const row = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button[aria-pressed]')).find((button) => button.textContent?.includes(SSH_PLUGIN.name));
    await vi.waitFor(() => expect(row()).toBeDefined());
    expect(row()!.getAttribute("aria-pressed")).toBe("true");
    expect(row()!.textContent).toContain(i18n.global.t("connection.disconnected"));
    expect(container.querySelector('[data-slot="popover-content"]')?.textContent).toContain(i18n.global.t("ai.pluginToolsClosedHint", { count: 1 }));

    await sendPrompt(container, "check memory");
    // The request carries the stored attachment; the backend drops it because the
    // connection is not open, so the run still gets no plugin tools.
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([SSH_PLUGIN.id]);
    expect(errors.map(String)).toEqual([]);
  });

  it("locks the plugin tools control to a plugin-connection target", async () => {
    aiAssistantMountApi.pluginToolPluginIds = ["sample.plugin"];
    const { container, errors, pinia } = await mountPanel(
      true,
      SSH_PLUGIN,
      (settings) => {
        configureAiPanel(settings);
        settings.defaultAiMode = "agent";
      },
      undefined,
      [POSTGRES],
    );
    useConnectionStore(pinia).connectedIds.add(SSH_PLUGIN.id);
    await settle();

    const trigger = container.querySelector<HTMLButtonElement>(".ai-plugin-tools-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(true);
    expect(trigger!.getAttribute("aria-label")).toBe(i18n.global.t("ai.pluginToolsFollowsTarget"));
    // The target follows itself into the run without any attachment.
    await sendPrompt(container, "check memory");
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput).pluginConnectionIds).toEqual([SSH_PLUGIN.id]);
    expect(errors.map(String)).toEqual([]);
  });

  it("reuses the chat already on the selection's namespace and attaches the chip there", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-b", connectionId: "postgres", database: "app", connectionName: "PostgreSQL" })];
    const { errors, container, panelRef } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    expect(container.textContent).toContain("previous question");

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: [{ source: "editor", label: "query-1", content: "select * from orders" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();

    // Same namespace → the chip lands in the chat that is already on screen.
    expect(container.querySelector("[data-ai-selection-chips]")?.textContent).toContain("query-1");
    expect(container.textContent).toContain("previous question");
    expect(aiAssistantMountApi.savedConversations).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  it("opens its own chat for another namespace without rewriting the stored conversation", async () => {
    const stored = storedConversation({ schema: "s1" });
    aiAssistantMountApi.conversations = [stored];
    const { errors, container, panelRef } = await mountPanel(
      true,
      CONN_A,
      (settings) => {
        configureAiPanel(settings);
        settings.restoreLastConversation = true;
      },
      undefined,
      [POSTGRES],
    );
    expect(container.textContent).toContain("previous question");

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: [{ source: "editor", label: "query-1", content: "select * from orders" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();

    // The #9902 contract: a trigger from another namespace opens its own chat…
    expect(container.textContent).not.toContain("previous question");
    expect(container.querySelector("[data-ai-selection-chips]")?.textContent).toContain("query-1");
    // …and never rewrites the existing record: same binding, same timestamp, and
    // nothing was written back (a `rebindConversation` regression would show up
    // here as a saved copy with connectionId "postgres").
    expect(stored.connectionId).toBe("conn-a");
    expect(stored.database).toBe("db_a");
    expect(stored.updatedAt).toBe("2026-09-27T00:00:00.000Z");
    expect(aiAssistantMountApi.savedConversations).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  // #12972: the database picked in the composer is the chat's execution target,
  // not just AI context, and it must survive the schema pick that follows. The
  // old schema belongs to the old database, so retargeting drops it instead of
  // carrying a namespace the new database may not even have.
  it("retargets the chat to the database picked in the composer and re-picks its schema (#12972)", async () => {
    aiAssistantMountApi.databaseNames = ["postgres", "appdb"];
    aiAssistantMountApi.schemaNames = ["old_schema", "public"];
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-pg", connectionId: "postgres", connectionName: "PostgreSQL", database: "postgres", schema: "old_schema" })];
    const { container, errors, pinia } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    // Loads the composer's database options without a real backend connect.
    useConnectionStore(pinia).connectedIds.add(POSTGRES.id);
    await settle();
    expect(container.textContent).toContain("previous question");

    // Open the database picker: the bound database is the marked target, appdb is context.
    container.querySelector<HTMLButtonElement>(".ai-database-selector-trigger")!.click();
    await vi.waitFor(() => expect(container.querySelector("[data-ai-database-target]")).not.toBeNull());
    expect(container.querySelector("[data-ai-database-target]")?.textContent).toContain(i18n.global.t("ai.databaseTarget"));

    // Promote appdb to the target through the UI.
    await vi.waitFor(() => expect(container.querySelector("[data-ai-database-target-action]")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("[data-ai-database-target-action]")!.click();

    // The old database's schema is dropped, and the new target is persisted.
    await vi.waitFor(() => {
      const saved = aiAssistantMountApi.savedConversations.at(-1) as { database?: string; schema?: string } | undefined;
      expect(saved?.database).toBe("appdb");
      expect(saved?.schema).toBeUndefined();
    });

    // Pick a schema in the retargeted database via the schema selector (SearchableSelect).
    const schemaTrigger = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title === i18n.global.t("editor.selectSchema"));
    expect(schemaTrigger).toBeDefined();
    schemaTrigger!.click();
    await vi.waitFor(() => {
      const option = [...container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')].find((button) => button.textContent?.trim() === "public");
      expect(option).toBeDefined();
    });
    [...container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')].find((button) => button.textContent?.trim() === "public")!.click();

    await vi.waitFor(() => {
      const saved = aiAssistantMountApi.savedConversations.at(-1) as { database?: string; schema?: string } | undefined;
      expect(saved?.database).toBe("appdb");
      expect(saved?.schema).toBe("public");
    });

    // The request that leaves for the backend targets appdb, not the previously bound postgres.
    await sendPrompt(container, "count orders");
    const input = aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput | undefined;
    expect(input).toBeTruthy();
    const context = input!.context as AiContext;
    expect(context.database).toBe("appdb");
    expect(context.schema).toBe("public");
    expect(errors.map(String)).toEqual([]);
  });

  // #16609: the AI schema picker shared the editor's cache, but unlike the
  // editor toolbar it did not react to a target-database change. Retargeting
  // therefore left the picker showing the old database's cached `public` list
  // and hid schemas that already existed in the new target.
  it("reloads the retargeted database's schemas instead of reusing the old picker cache (#16609)", async () => {
    aiAssistantMountApi.databaseNames = ["postgres", "appdb"];
    // `reporting` already exists in appdb; only the picker's cache is behind.
    aiAssistantMountApi.schemaNamesByDatabase = (database) => (database === "appdb" ? ["public", "reporting"] : ["public"]);
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-pg", connectionId: "postgres", connectionName: "PostgreSQL", database: "postgres", schema: "public" })];
    const { container, errors, pinia } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    useConnectionStore(pinia).connectedIds.add(POSTGRES.id);
    await settle();

    const schemaOptions = () => [...container.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')].map((button) => button.textContent?.trim() ?? "");
    const schemaTrigger = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title === "public" || button.title === i18n.global.t("editor.selectSchema"));

    // Prime the shared cache with the old target's schema list.
    schemaTrigger()!.click();
    await vi.waitFor(() => expect(schemaOptions()).toContain("public"));
    expect(schemaOptions()).not.toContain("reporting");
    schemaTrigger()!.click();

    // The editor read appdb's schemas before `reporting` was created. The
    // picker shares that cache, so the retarget starts from a stale list.
    const appdbKey = schemaOptionsCacheKey(POSTGRES.id, "appdb", false);
    schemaOptionsByKey.value[appdbKey] = ["public"];

    // Promote appdb to the target through the composer.
    container.querySelector<HTMLButtonElement>(".ai-database-selector-trigger")!.click();
    await vi.waitFor(() => expect(container.querySelector("[data-ai-database-target-action]")).not.toBeNull());
    container.querySelector<HTMLButtonElement>("[data-ai-database-target-action]")!.click();
    await vi.waitFor(() => {
      const saved = aiAssistantMountApi.savedConversations.at(-1) as { database?: string } | undefined;
      expect(saved?.database).toBe("appdb");
    });

    // The retarget itself is a metadata boundary: the new database's schemas
    // are read even before the user opens the dropdown again.
    await vi.waitFor(() => expect(aiAssistantMountApi.listSchemasCalls.some((call) => call.database === "appdb")).toBe(true));
    await vi.waitFor(() => expect(schemaOptionsByKey.value[appdbKey]).toEqual(["public", "reporting"]));

    // The schema the stale list was missing is offered as soon as it opens.
    schemaTrigger()!.click();
    await vi.waitFor(() => expect(schemaOptions()).toContain("reporting"));
    expect(schemaOptions()).toEqual(expect.arrayContaining(["public", "reporting"]));
    schemaTrigger()!.click();
    await settle();

    // A schema created after the retarget (or after the first load) must show up
    // when the picker is opened, even when the target database did not move.
    aiAssistantMountApi.schemaNamesByDatabase = (database) => (database === "appdb" ? ["public", "reporting", "staging"] : ["public"]);
    schemaTrigger()!.click();
    await vi.waitFor(() => expect(schemaOptions()).toContain("staging"));
    expect(schemaOptions()).toEqual(expect.arrayContaining(["public", "reporting"]));
    expect(errors.map(String)).toEqual([]);
  });

  // The retarget refresh is passive: it is not the user asking to connect. A
  // connection closed in the sidebar must stay closed (the editor toolbar's
  // prefetch skips it for the same reason) until the user opens the picker.
  it("does not wake a connection the user closed when the bound target changes (#16609)", async () => {
    // One chat on a connection that is still open, and two on the connection
    // the user is about to close (one per target database). The newest opens.
    aiAssistantMountApi.conversations = [
      storedConversation({ id: "conv-open", connectionId: "pg-open", connectionName: "PostgreSQL (open)", database: "postgres", schema: "public", updatedAt: "2026-10-03T00:00:00.000Z" }),
      storedConversation({ id: "conv-closed", connectionId: "postgres", connectionName: "PostgreSQL", database: "postgres", schema: "public", updatedAt: "2026-10-01T00:00:00.000Z" }),
      storedConversation({ id: "conv-closed-appdb", connectionId: "postgres", connectionName: "PostgreSQL", database: "appdb", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const PG_OPEN: ConnectionConfig = { ...POSTGRES, id: "pg-open", name: "PostgreSQL (open)" };
    const { errors, panelRef, pinia } = await mountPanel(
      true,
      PG_OPEN,
      (settings) => {
        configureAiPanel(settings);
        settings.restoreLastConversation = true;
      },
      undefined,
      [POSTGRES],
    );
    const connectionStore = useConnectionStore(pinia);
    connectionStore.connectedIds.add(PG_OPEN.id);
    const ensureConnected = vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined);
    await settle();

    // What the sidebar's "Close connection" leaves behind; the write itself is
    // covered by connectionStore.userClosedConnection.spec.
    connectionStore.userClosedConnectionIds = new Set([POSTGRES.id]);
    const schemaReads = () => aiAssistantMountApi.listSchemasCalls.filter((call) => call.connectionId === POSTGRES.id);
    const wakeUps = () => ensureConnected.mock.calls.filter(([connectionId]) => connectionId === POSTGRES.id);

    // Opening a chat bound to the closed connection moves the binding to it.
    panelRef.value!.selectConversationById("conv-closed");
    await settle();
    expect(schemaReads()).toEqual([]);
    expect(wakeUps()).toEqual([]);

    // Moving to its other database is the other retarget path.
    panelRef.value!.selectConversationById("conv-closed-appdb");
    await settle();
    expect(schemaReads()).toEqual([]);
    expect(wakeUps()).toEqual([]);

    // Once the user reconnects on purpose, the next retarget refreshes again.
    connectionStore.userClosedConnectionIds = new Set();
    connectionStore.connectedIds.add(POSTGRES.id);
    panelRef.value!.selectConversationById("conv-closed");
    await vi.waitFor(() => expect(schemaReads()).toContainEqual({ connectionId: POSTGRES.id, database: "postgres" }));
    expect(wakeUps().map(([connectionId]) => connectionId)).toEqual([POSTGRES.id]);
    expect(errors.map(String)).toEqual([]);
  });

  it("carries the selection into the outgoing request and marks an over-budget one visibly", async () => {
    const { errors, container, panelRef } = await mountPanel(true, POSTGRES, configureAiPanel);
    const oversized = "x".repeat(AI_SELECTION_CONTEXT_MAX_CHARS + 25);

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: [{ source: "editor", label: "huge.sql", content: oversized }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();

    const chip = container.querySelector("[data-ai-selection-chips]");
    expect(chip?.textContent).toContain("huge.sql");
    // Truncation has to be visible (R5), not just flagged internally.
    expect(chip?.textContent).toContain(i18n.global.t("ai.attachmentTruncatedStatus"));
    expect(chip?.querySelector("[title]")?.getAttribute("title")).toContain(i18n.global.t("ai.attachmentTruncatedStatus"));
    // The panel was blank: the target went into the draft in place, so no extra
    // empty conversation was written (R2).
    expect(aiAssistantMountApi.savedConversations).toEqual([]);
    expect(container.querySelector("[data-ai-composer-context-row]")?.textContent).toContain("PostgreSQL");

    // The box is empty: the user's own words are the request.
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    expect(textarea.value).toBe("");
    textarea.value = "explain this";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await settle();

    const input = aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput;
    expect(input).toBeTruthy();
    const context = input.context as AiContext;
    expect(context.connectionId).toBe("postgres");
    expect(context.selections).toHaveLength(1);
    // The 12 000-char budget holds through the real send path, not just in the helper.
    expect(context.selections![0].content).toHaveLength(AI_SELECTION_CONTEXT_MAX_CHARS);
    expect(context.selections![0].content).toBe(oversized.slice(0, AI_SELECTION_CONTEXT_MAX_CHARS));
    expect(context.selections![0].truncated).toBe(true);
    // …and it reaches the model as data, while the instruction stays the user's.
    const request = buildAgentRequest(input);
    const userTurn = request.messages.at(-1)?.content ?? "";
    expect(userTurn).toContain("<attached-text-data>");
    expect(userTurn).toContain("Source: editor — huge.sql (truncated)");
    expect(request.taskContract.userRequest).toBe("explain this");
    // Composer context is consumed by the send, so the next turn cannot resend it.
    expect(container.querySelector("[data-ai-selection-chips]")).toBeNull();
    // Positive control for the persistence spy the routing tests rely on: a send
    // does write a conversation record, bound to the trigger's namespace.
    expect(aiAssistantMountApi.savedConversations.length).toBeGreaterThan(0);
    for (const saved of aiAssistantMountApi.savedConversations) {
      expect(saved.connectionId).toBe("postgres");
      expect(saved.database).toBe("app");
    }
    expect(errors.map(String)).toEqual([]);
  });

  it("stops stacking selection chips at the aggregate budget", async () => {
    const { errors, container, panelRef } = await mountPanel(true, POSTGRES, configureAiPanel);

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: Array.from({ length: 9 }, (_, i) => ({ source: "editor" as const, label: `sel-${i + 1}`, content: "select 1" })),
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();

    const chips = container.querySelector("[data-ai-selection-chips]");
    expect(chips?.textContent).toContain("sel-8");
    // The 9th gesture is rejected by the count budget instead of stacking
    // another chip into the same request.
    expect(chips?.textContent).not.toContain("sel-9");
    expect(errors.map(String)).toEqual([]);
  });

  it("runs 'Fix with AI' against the editor tab's namespace, not the ambient connection", async () => {
    // The panel sits on ConnA while the failing query came from the postgres tab.
    const { errors, panelRef } = await mountPanel(true, CONN_A, configureAiPanel, undefined, [POSTGRES]);

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      action: "fix",
      instruction: 'syntax error at or near "form"',
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();

    const input = aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput;
    expect(input?.action).toBe("fix");
    expect(input?.instruction).toContain("syntax error");
    // The binding is applied synchronously before `triggerAction` → `send()`, so
    // the request cannot leave with the ambient target (R1/R2).
    expect((input.context as AiContext).connectionId).toBe("postgres");
    expect(errors.map(String)).toEqual([]);
  });

  it("sends the failed statement with its error instead of the edited SQL or older conversation context", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ messages: [{ role: "user", content: "Explain SELECT 42 AS earlier_query" }] })];
    const tab = {
      id: "query-13288",
      title: "Query 13288",
      connectionId: "conn-a",
      database: "db_a",
      sql: "SELECT 99 AS edited_after_execution;",
      resultBaseSql: "SELECT 42 AS earlier_query; SHOW INDEX;",
      lastExecutedSql: "SELECT 100 AS another_execution;",
      result: { columns: ["Error"], rows: [["MySQL ERROR 1064"]], execution_error: true, sourceStatement: "SHOW INDEX" },
    } as QueryTab;
    const { errors, panelRef } = await mountPanel(true, CONN_A, configureAiPanel, undefined, [], tab);
    panelRef.value!.selectConversationById("conv-a");
    await settle();

    // Staged editor selections must not consume the failed statement's budget.
    for (let index = 0; index < 8; index++) {
      panelRef.value!.openExternalContext({ target: { connectionId: "conn-a", database: "db_a" }, selections: [{ source: "editor", content: `SELECT ${index}` }] });
    }
    const selection = queryErrorSelection(tab)!;
    // A lazy panel mount or another execution can replace the result meanwhile.
    tab.result!.sourceStatement = "SELECT 101 AS next_execution";
    panelRef.value!.openExternalContext({
      target: { connectionId: "conn-a", database: "db_a" },
      action: "fix",
      instruction: "MySQL ERROR 1064",
      selections: [selection],
    });
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(1));

    const input = aiAssistantMountApi.runAgentStreamInputs[0] as AiRequestInput;
    expect(input.action).toBe("fix");
    expect(input.instruction).toBe("MySQL ERROR 1064");
    expect(input.context.currentSql).toBe("SHOW INDEX");
    expect(input.context.selections).toEqual([{ id: expect.any(String), source: "query-error", label: "Query 13288", content: "SHOW INDEX" }]);
    const request = buildAgentRequest(input, aiAssistantMountApi.runAgentStreamHistories[0] as never);
    expect(request.systemPrompt).toContain("Current SQL:\nSHOW INDEX");
    expect(request.systemPrompt).not.toContain("edited_after_execution");
    expect(request.messages.at(-1)?.content).toContain("MySQL ERROR 1064");
    expect(request.messages.at(-1)?.content).toContain("Source: query-error");
    expect(request.messages.at(-1)?.content).toContain("SHOW INDEX");
    expect(request.messages.some((message) => message.content.includes("Explain SELECT 42 AS earlier_query"))).toBe(true);
    await settle();
    const savedUserMessage = aiAssistantMountApi.savedConversations.at(-1)?.messages as Array<{ role: string; selectionsOmitted?: boolean; selections?: unknown[] }>;
    expect(savedUserMessage.findLast((message) => message.role === "user")?.selectionsOmitted).toBe(true);
    expect(savedUserMessage.findLast((message) => message.role === "user")?.selections).toBeUndefined();
    panelRef.value!.openExternalContext({ target: { connectionId: "conn-a", database: "db_a" }, action: "explain", instruction: "Explain current SQL" });
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(2));
    const nextInput = aiAssistantMountApi.runAgentStreamInputs[1] as AiRequestInput;
    expect(nextInput.context.currentSql).toBe("SELECT 99 AS edited_after_execution;");
    expect(nextInput.context.selections).toBeUndefined();
    expect(errors.map(String)).toEqual([]);
  });

  it.each(["ERROR B", "ERROR A"])("keeps concurrent fix requests paired while skills load (next error: %s)", async (nextError) => {
    const { errors, container, panelRef } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.desktopSettings = { ...settings.desktopSettings, custom_ai_skill_auto_enabled: true };
    });
    let resolveCatalog!: (catalog: UserSkillsListResult) => void;
    aiAssistantMountApi.listUserSkills.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCatalog = resolve;
        }),
    );
    panelRef.value!.openExternalContext({
      target: { connectionId: "conn-a", database: "db_a" },
      action: "fix",
      instruction: "ERROR A",
      selections: [{ source: "query-error", label: "Failed A", content: "SHOW INDEX" }],
    });
    await vi.waitFor(() => expect(resolveCatalog).toBeTypeOf("function"));
    expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(0);
    panelRef.value!.openExternalContext({
      target: { connectionId: "conn-a", database: "db_a" },
      action: "fix",
      instruction: nextError,
      selections: [{ source: "query-error", label: "Failed B", content: "SELECT * FROM missing_b" }],
    });
    resolveCatalog({ defaultRoot: { status: "ok", skills: [] }, customRoot: null });
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(1));
    const firstInput = aiAssistantMountApi.runAgentStreamInputs[0] as AiRequestInput;
    expect(firstInput.instruction).toBe("ERROR A");
    expect(firstInput.context.currentSql).toBe("SHOW INDEX");
    expect(firstInput.context.selections?.map((selection) => selection.content)).toEqual(["SHOW INDEX"]);
    await vi.waitFor(() => expect(sendControl(container).title).not.toBe(i18n.global.t("ai.stopGenerating")));

    // The busy send guard leaves the next request in the composer. Finishing
    // the first send must not consume that newer SQL or its error text.
    expect(container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")?.value).toBe(nextError);
    expect(container.querySelector("[data-ai-selection-chips]")?.textContent).toContain("Failed B");
    sendControl(container).click();
    await vi.waitFor(() => expect(aiAssistantMountApi.runAgentStreamInputs).toHaveLength(2));
    const secondInput = aiAssistantMountApi.runAgentStreamInputs[1] as AiRequestInput;
    expect(secondInput.instruction).toBe(nextError);
    expect(secondInput.context.currentSql).toBe("SELECT * FROM missing_b");
    expect(secondInput.context.selections?.map((selection) => selection.content)).toEqual(["SELECT * FROM missing_b"]);
    await settle();
    expect(container.querySelector("[data-ai-selection-chips]")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it.each([
    { result: { sourceStatement: "SHOW INDEX" }, resultBaseSql: "SELECT 1; SHOW INDEX;", lastExecutedSql: "SELECT 2", expected: "SHOW INDEX" },
    { result: { sourceStatement: "SELECT * FROM missing" }, resultSortedSql: "SELECT * FROM missing ORDER BY id", resultBaseSql: "SELECT * FROM missing", lastExecutedSql: "SELECT 2", expected: "SELECT * FROM missing ORDER BY id" },
    { resultBaseSql: "SHOW INDEX", lastExecutedSql: "SELECT 2", expected: "SHOW INDEX" },
    { lastExecutedSql: "SHOW INDEX", expected: "SHOW INDEX" },
    { expected: undefined },
  ])("resolves the failed result SQL from recorded execution: $expected", ({ expected, ...recorded }) => {
    const selection = queryErrorSelection({ title: "Query", sql: "SELECT 99 AS unsaved_edit", ...recorded } as QueryTab);
    expect(selection?.content).toBe(expected);
    expect(queryErrorSelection(undefined)).toBeUndefined();
  });

  it("opens a new chat bound to the tree node's namespace and keeps its table mention", async () => {
    aiAssistantMountApi.conversations = [storedConversation()];
    const { errors, container, panelRef } = await mountPanel(
      true,
      CONN_A,
      (settings) => {
        configureAiPanel(settings);
        settings.restoreLastConversation = true;
      },
      undefined,
      [POSTGRES],
    );
    expect(container.textContent).toContain("previous question");

    // What App.vue's `addToAi` now hands over: a target plus the node's tables.
    panelRef.value!.openExternalContext({ target: { connectionId: "postgres", database: "app" }, tableMentions: [{ schema: "public", table: "orders" }] });
    await settle();

    expect(container.textContent).not.toContain("previous question");
    // The composer renders the mention label without the `@` sigil.
    expect(container.textContent).toContain("public.orders");
    expect(aiAssistantMountApi.savedConversations).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  it("persists a selection footprint, not its label or content", async () => {
    const { errors, container, panelRef } = await mountPanel(true, POSTGRES, configureAiPanel);

    panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: [{ source: "editor", label: "query-1", content: "select * from orders" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();
    expect(container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")?.value).toBe("");
    sendControl(container).click();
    await settle();

    const stored = aiAssistantMountApi.savedConversations.at(-1) as {
      title?: string;
      messages: Array<{ role: string; content: string; mentions?: unknown[]; selectionsOmitted?: boolean }>;
    };
    const storedUserTurn = stored.messages.find((message) => message.role === "user")!;
    // Only the boolean: the record is cloud-synced, so neither the (up to
    // 12 000-char) text nor a per-message label may be written to it.
    expect(storedUserTurn.selectionsOmitted).toBe(true);
    expect(storedUserTurn.content).toBe("");
    expect(storedUserTurn.mentions).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain("select * from orders");
    // The conversation *title* still names the turn from the chip label, exactly
    // as it does for a table mention — that is a name for the chat, not a claim
    // that the content is still around.
    expect(stored.title).toBe("query-1");
    expect(errors.map(String)).toEqual([]);
  });

  // #10058 follow-up continuity: the selection used to live in `message.content`
  // (the composer prefill), so it survived a reload by accident. In the context
  // channel its text is session-only, so the model must be told instead of
  // receiving an empty user turn. Both directions are asserted here, because the
  // note firing unconditionally would also pass a restart-only test.
  it("tells the model a prior selection is gone after a restart, but not while it is still live", async () => {
    const first = await mountPanel(true, POSTGRES, configureAiPanel);

    first.panelRef.value!.openExternalContext({
      target: { connectionId: "postgres", database: "app" },
      selections: [{ source: "editor", label: "query-1", content: "select * from orders" }],
      unresolvedKey: "ai.externalTargetUnavailable",
    });
    await settle();
    const firstTextarea = first.container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    firstTextarea.value = "explain this";
    firstTextarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(first.container).click();
    await settle();

    // Same session, second turn: the selection is still live on the message, so
    // it replays into the data block and no omission note may appear.
    const secondTextarea = first.container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    secondTextarea.value = "and again";
    secondTextarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(first.container).click();
    await settle();

    const liveHistory = (aiAssistantMountApi.runAgentStreamHistories.at(-1) as Array<{ content: string }>)!;
    const liveTurn = liveHistory.find((message) => message.content.includes("select * from orders"))!;
    expect(liveTurn).toBeTruthy();
    expect(liveTurn.content).toContain("Source: editor — query-1");
    expect(liveTurn.content).not.toContain("Prior-turn selection content");

    // Restart: mount a fresh panel over the record that was written.
    const stored = aiAssistantMountApi.savedConversations.at(-1)!;
    cleanups.shift()?.();
    aiAssistantMountApi.conversations = [stored];
    aiAssistantMountApi.runAgentStreamInputs = [];
    aiAssistantMountApi.runAgentStreamHistories = [];
    const second = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    // The turn must still be on screen: with the selection text gone and no
    // mention or content to render, the bubble's own `v-if` would otherwise drop
    // the whole turn the user sent.
    expect(second.container.textContent).toContain(i18n.global.t("ai.selectionChipLabel"));
    expect(second.container.textContent).toContain(i18n.global.t("ai.attachmentUnavailableAfterReload"));
    const reloadedTextarea = second.container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    reloadedTextarea.value = "now what about the columns?";
    reloadedTextarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(second.container).click();
    await settle();

    const reloadedHistory = (aiAssistantMountApi.runAgentStreamHistories.at(-1) as Array<{ content: string }>)!;
    const replayedTurn = reloadedHistory.find((message) => message.content.includes("Prior-turn selection content"))!;
    expect(replayedTurn).toBeTruthy();
    // The text itself is gone (never persisted), so it is not replayed.
    expect(replayedTurn.content).not.toContain("select * from orders");
    // Sending after the first reload snapshots the old user turn again. Its
    // footprint must survive that second persistence cycle as well.
    const resaved = aiAssistantMountApi.savedConversations.at(-1) as { messages: Array<{ role: string; selectionsOmitted?: boolean }> };
    expect(resaved.messages.find((message) => message.role === "user")?.selectionsOmitted).toBe(true);
    expect(second.errors.map(String)).toEqual([]);
  });

  // --- Skills (prd 09-30): the listing gate, the two chip states, the forced load ---

  const SKILL = { id: "d-review", name: "sql-review", description: "review rules" };
  const SKILL_BODY = "---\nname: sql-review\ndescription: review rules\n---\n\nAlways check the WHERE clause.";

  function configureSkillCatalog(skills: Array<{ id: string; name: string; description: string }> = [SKILL]): void {
    aiAssistantMountApi.skillCatalog = { defaultRoot: { status: "ok", skills }, customRoot: null };
  }

  function configureSkillRead(failures: Array<{ id: string; reason: string }> = []): void {
    aiAssistantMountApi.skillReadResult = failures.length ? { skills: [], failures } : { skills: [{ ...SKILL, content: SKILL_BODY }], failures: [] };
  }

  /**
   * Opens the real selector popover and returns it. Selecting a row does not close
   * it, so an already-open popover is reused.
   */
  async function openSkillSelector(container: HTMLElement): Promise<HTMLElement> {
    const trigger = container.querySelector<HTMLElement>(".ai-skills-selector-trigger")!;
    let popover = container.querySelector<HTMLElement>('[data-slot="popover-content"]');
    if (!popover) {
      trigger.click();
      await settle();
      popover = container.querySelector<HTMLElement>('[data-slot="popover-content"]');
    }
    expect(popover).not.toBeNull();
    return popover!;
  }

  /** Drives the real selector: open the popover and tick the one listed skill. */
  async function selectSkill(container: HTMLElement): Promise<void> {
    const popover = await openSkillSelector(container);
    const row = Array.from(popover.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes(SKILL.name));
    expect(row).toBeTruthy();
    row!.click();
    await settle();
  }

  function skillChip(container: HTMLElement): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(".ai-skill-chip");
  }

  function skillHint(container: HTMLElement): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(".ai-skill-hint");
  }

  /** The send-blocked banner is the panel's only `role="alert"` region. */
  function skillBanner(container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>('[role="alert"]');
  }

  /** A recovery action inside that banner, addressed by its rendered label. */
  function skillBannerButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="alert"] button')).find((button) => button.textContent?.trim() === label);
  }

  async function sendPrompt(container: HTMLElement, text: string): Promise<void> {
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = text;
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await settle();
  }

  function lastHistory(): Array<{ role: string; content: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; toolCallId?: string }> {
    return aiAssistantMountApi.runAgentStreamHistories.at(-1) as Array<{
      role: string;
      content: string;
      toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      toolCallId?: string;
    }>;
  }

  // `/skill` rides a second command source and must reach the same selector the
  // context-row button opens, on a different trigger (the palette entry fires on
  // `mousedown` so the textarea keeps focus).
  //
  // Scope note: this file stubs the popover, so it only proves the entry exists,
  // consumes the typed command and drives the open state. The dismissal
  // regression — the programmatic open was followed by a textarea focus, which
  // reka read as focus-outside and closed the popover — is invisible behind that
  // stub and is pinned by `AiAssistant.skillPaletteFocus.spec.ts`, which mounts
  // the real popover. Keep both.
  it("opens the skill selector from the /skill palette entry", async () => {
    configureSkillCatalog();
    // Self-sufficient catalog: under `-t` this test runs alone, so the file's
    // afterEach re-arm of the default mock has not happened yet.
    aiAssistantMountApi.listUserSkills.mockImplementation(() => Promise.resolve(aiAssistantMountApi.skillCatalog));
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.focus();
    textarea.value = "/skill";
    textarea.setSelectionRange(6, 6);
    textarea.dispatchEvent(new Event("input"));
    await settle();

    const paletteEntry = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.includes("/skill"));
    expect(paletteEntry, "/skill palette entry").toBeDefined();
    paletteEntry!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await settle();

    // The typed command text is consumed either way.
    expect(textarea.value).toBe("");
    const popover = container.querySelector<HTMLElement>('[data-slot="popover-content"]');
    expect(popover, "skill selector popover").not.toBeNull();
    expect(popover!.textContent).toContain(i18n.global.t("ai.skillsGroupDefault"));
    expect(errors.map(String)).toEqual([]);
  });

  // Req 5: the toggle alone opens the gate — no selection needed — and the tool
  // flag follows the listing rather than being a second decision (ADR Decision 10).
  it("injects the skill listing from the Settings toggle with nothing selected", async () => {
    configureSkillCatalog();
    const { errors, container } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.desktopSettings = { ...settings.desktopSettings, custom_ai_skill_auto_enabled: true };
    });
    expect(skillChip(container)).toBeNull();

    await sendPrompt(container, "which tables are stale?");

    const custom = aiAssistantMountApi.runAgentStreamCustoms.at(-1) as { skillListing?: string[] } | undefined;
    // The entry line is language-neutral, so the assertion does not depend on the
    // active locale; the unselected entry carries no [user-selected] marker.
    expect(custom?.skillListing?.join("\n")).toContain(`- ${SKILL.name} [default]: review rules`);
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as { allowSkills?: boolean }).allowSkills).toBe(true);
    // Assembled by the real prompt builder: the listing really reaches the
    // system prompt, not just the request object.
    const request = buildAgentRequest(aiAssistantMountApi.runAgentStreamInputs.at(-1) as AiRequestInput, [], custom);
    expect(request.systemPrompt).toContain(`- ${SKILL.name} [default]: review rules`);
    expect(errors.map(String)).toEqual([]);
  });

  it("lights the chip from a completed use_skill call and keeps it after reopening the panel", async () => {
    configureSkillCatalog();
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      // The id comes from the backend's own answer. Deriving it from the call
      // arguments would light a chip even when the call loaded nothing.
      onEvent({
        type: "tool_call_end",
        tool_call_id: "call-1",
        tool_name: "use_skill",
        result: { content: "skill body", explain_data: { skillId: SKILL.id } },
        is_error: false,
      });
      return "reviewed";
    };
    const first = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(first.container);
    expect(skillChip(first.container)!.textContent).not.toContain(i18n.global.t("ai.skillsLoadedState"));

    await sendPrompt(first.container, "review this query");
    expect(skillChip(first.container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));

    // Panel closed and reopened over the same conversation. The selection itself
    // is panel-session state, so the user re-picks the skill — and the loaded
    // state must already be on the chip instead of resetting with the panel.
    const stored = aiAssistantMountApi.savedConversations.at(-1)!;
    cleanups.shift()?.();
    aiAssistantMountApi.conversations = [stored];
    aiAssistantMountApi.runAgentStreamInputs = [];
    aiAssistantMountApi.runAgentStreamHistories = [];
    aiAssistantMountApi.runAgentStreamCustoms = [];
    const second = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    expect(second.container.textContent).toContain("review this query");
    await selectSkill(second.container);
    expect(skillChip(second.container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));
    expect(second.errors.map(String)).toEqual([]);
  });

  // A `use_skill` that ends in an error loaded nothing, so no chip may claim it
  // did: a lit chip is a fact that later re-reads that skill's body into the
  // prompt.
  it("does not mark a skill loaded when the use_skill call ends in an error", async () => {
    configureSkillCatalog();
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      onEvent({ type: "tool_call_start", tool_call_id: "call-1", tool_name: "use_skill", args: { skill: SKILL.name, source: "default" } });
      // The ambiguity answer: two skills share the name, so nothing was loaded.
      onEvent({
        type: "tool_call_end",
        tool_call_id: "call-1",
        tool_name: "use_skill",
        result: { content: "Several skills are named ..." },
        is_error: true,
      });
      return "reviewed";
    };
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);

    await sendPrompt(container, "review this query");

    expect(skillChip(container)).not.toBeNull();
    expect(skillChip(container)!.textContent).not.toContain(i18n.global.t("ai.skillsLoadedState"));
    expect(errors.map(String)).toEqual([]);
  });

  // Regression: the load used to be recorded on `tool_call_start`, before the
  // tool had run, so an uncompleted call lit the chip.
  it("does not mark a skill loaded from an in-flight tool_call_start", async () => {
    configureSkillCatalog();
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      onEvent({ type: "tool_call_start", tool_call_id: "call-1", tool_name: "use_skill", args: { skill: SKILL.name, source: "default" } });
      return "reviewed";
    };
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);

    await sendPrompt(container, "review this query");

    expect(skillChip(container)).not.toBeNull();
    expect(skillChip(container)!.textContent).not.toContain(i18n.global.t("ai.skillsLoadedState"));
    expect(errors.map(String)).toEqual([]);
  });

  it("shows the one-time hint until a selected skill is loaded, and clicking it loads", async () => {
    configureSkillCatalog();
    configureSkillRead();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);

    await selectSkill(container);
    expect(skillHint(container)).not.toBeNull();
    expect(skillHint(container)!.textContent?.trim()).toBe(i18n.global.t("ai.skillsPreloadHint", { name: SKILL.name }));

    // A further turn does not spawn a second hint: it is latched, not per-turn.
    await sendPrompt(container, "anything else");
    expect(container.querySelectorAll(".ai-skill-hint").length).toBe(1);

    // Clicking it is the same force-load as the chip, and loading is what makes
    // it fall away.
    skillHint(container)!.click();
    await settle();
    expect(skillHint(container)).toBeNull();
    expect(skillChip(container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));
    expect(errors.map(String)).toEqual([]);
  });

  it("does not re-show the hint once it has been shown in this conversation", async () => {
    configureSkillCatalog();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);

    await selectSkill(container);
    expect(skillHint(container)).not.toBeNull();

    container.querySelector<HTMLButtonElement>(".ai-skill-chip-remove")!.click();
    await settle();
    expect(skillHint(container)).toBeNull();

    await selectSkill(container);
    expect(skillChip(container)).not.toBeNull();
    expect(skillHint(container)).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  // Req 13's core promise: the body reaches the model, and nothing but the fact
  // reaches the record. A conversation record is the record a chat sync or backup
  // would ship, so a body (up to 1 MiB per skill) must never be written into it —
  // the same rule the #10058 selection footprint follows.
  it("replays a forced skill load without writing its body into the record", async () => {
    configureSkillCatalog();
    configureSkillRead();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);

    skillChip(container)!.click();
    await settle();
    expect(aiAssistantMountApi.skillReadCalls.at(-1)).toEqual([SKILL.id]);
    expect(skillChip(container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));

    await sendPrompt(container, "review this query");

    const history = lastHistory();
    const call = history.find((message) => message.toolCalls?.length);
    const result = history.find((message) => message.role === "tool");
    expect(call?.toolCalls?.[0]).toMatchObject({ name: "use_skill", arguments: { skill: SKILL.name, source: "default" } });
    // The pair is a real round: the result answers the call it was paired with.
    expect(result?.toolCallId).toBe(call?.toolCalls?.[0].id);
    expect(result?.content).toContain("Always check the WHERE clause.");
    // The listing (and with it the tool table) is there for that request.
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as { allowSkills?: boolean }).allowSkills).toBe(true);

    const saved = aiAssistantMountApi.savedConversations.at(-1)! as unknown as {
      messages: Array<{ role: string; content: string; loadedSkillIds?: string[] }>;
    };
    // The fact, on the newest assistant turn — and no body anywhere in the record.
    expect(saved.messages.filter((message) => message.loadedSkillIds?.length).map((message) => message.loadedSkillIds)).toEqual([[SKILL.id]]);
    expect(saved.messages.some((message) => message.role === "tool")).toBe(false);
    expect(JSON.stringify(saved)).not.toContain("Always check the WHERE clause.");
    expect(errors.map(String)).toEqual([]);

    // Restart over that record: the body is gone from memory (a hand-built record
    // stands in for one written by a previous app run, so this process never held
    // the body), the chip is lit from the fact alone, and the body comes back from
    // disk for the request that needs it.
    cleanups.shift()?.();
    aiAssistantMountApi.conversations = [
      storedConversation({
        id: "conv-skill-restored",
        connectionId: "postgres",
        database: "app",
        connectionName: "PostgreSQL",
        messages: [
          { role: "user", content: "review this query" },
          { role: "assistant", content: "reviewed", loadedSkillIds: [SKILL.id] },
        ],
      }),
    ];
    aiAssistantMountApi.runAgentStreamInputs = [];
    aiAssistantMountApi.runAgentStreamHistories = [];
    aiAssistantMountApi.runAgentStreamCustoms = [];
    aiAssistantMountApi.skillReadCalls = [];
    const second = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    await selectSkill(second.container);
    expect(skillChip(second.container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));
    expect(aiAssistantMountApi.skillReadCalls).toEqual([]);

    await sendPrompt(second.container, "and the indexes?");
    expect(aiAssistantMountApi.skillReadCalls).toEqual([[SKILL.id]]);
    const replayed = lastHistory().find((message) => message.role === "tool");
    expect(replayed?.content).toContain("Always check the WHERE clause.");
    expect(second.errors.map(String)).toEqual([]);
  });

  // The body is session-only, so a conversation can outlive it (the skill was
  // deleted, or grew past the read limit). The fact must then stop claiming the
  // skill is loaded instead of leaving a lit chip over a body nobody has.
  it("clears the fact when a recorded skill can no longer be read", async () => {
    configureSkillCatalog();
    configureSkillRead([{ id: SKILL.id, reason: "oversized" }]);
    useToast().dismissToast();
    useToast().message.value = "";
    aiAssistantMountApi.conversations = [
      storedConversation({
        id: "conv-skill-gone",
        connectionId: "postgres",
        database: "app",
        connectionName: "PostgreSQL",
        messages: [
          { role: "user", content: "review this query" },
          { role: "assistant", content: "reviewed", loadedSkillIds: [SKILL.id] },
        ],
      }),
    ];
    const { errors, container } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    await selectSkill(container);
    expect(skillChip(container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));

    await sendPrompt(container, "and the indexes?");

    // The restore was attempted for the recorded id — the body is not in this
    // process, and a distinct conversation id keeps a sibling test's session body
    // from satisfying it.
    expect(aiAssistantMountApi.skillReadCalls.at(-1)).toEqual([SKILL.id]);
    expect(useToast().message.value).toContain(i18n.global.t("ai.skillsReasonOversized"));
    expect(skillChip(container)!.textContent).not.toContain(i18n.global.t("ai.skillsLoadedState"));
    // The request still went out — without the body it could not restore.
    expect(lastHistory().some((message) => message.role === "tool")).toBe(false);
    // And the record stops asserting it: the next snapshot no longer carries it.
    const resaved = aiAssistantMountApi.savedConversations.at(-1) as { messages: Array<{ loadedSkillIds?: string[] }> };
    expect(resaved.messages.some((message) => message.loadedSkillIds?.length)).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });

  // The refusal is the guard: a body that hit the read limit would be injected as
  // a tool result and wreck the context, so it is reported instead — and nothing
  // enters the history.
  it("reports a refused skill read instead of injecting a body", async () => {
    configureSkillCatalog();
    configureSkillRead([{ id: SKILL.id, reason: "oversized" }]);
    useToast().dismissToast();
    useToast().message.value = "";
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);

    skillChip(container)!.click();
    await settle();

    expect(aiAssistantMountApi.skillReadCalls.at(-1)).toEqual([SKILL.id]);
    expect(useToast().visible.value).toBe(true);
    expect(useToast().message.value).toContain(i18n.global.t("ai.skillsReasonOversized"));
    expect(skillChip(container)!.textContent).not.toContain(i18n.global.t("ai.skillsLoadedState"));

    await sendPrompt(container, "review this query");
    expect(lastHistory().some((message) => message.role === "tool")).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });

  // The send-blocked banner (Req 15 / ADR Decision 8). Bodies load on demand, so
  // a deleted or unreadable file no longer stops a request — but a skill the user
  // ticked that is no longer in the catalog still does, and the failure has to
  // name which skill and offer the way out rather than failing silently.
  it("blocks the send and names a selected skill the catalog no longer lists", async () => {
    configureSkillCatalog();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);
    expect(skillChip(container)).not.toBeNull();

    // The skill disappears between selection and send. The send path re-reads the
    // catalog (metadata only, never a body) and refuses before assembling any
    // request.
    aiAssistantMountApi.skillCatalog = { defaultRoot: { status: "ok", skills: [] }, customRoot: null };
    await sendPrompt(container, "review this query");

    expect(aiAssistantMountApi.runAgentStreamInputs).toEqual([]);
    const banner = skillBanner(container)!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain(i18n.global.t("ai.skillsSendBlocked"));
    expect(banner.textContent).toContain(SKILL.name);
    // An `ok` root that simply lacks the id is `not_found`. The two reasons carry
    // different copy, and only `root_unavailable` offers Open Settings.
    expect(banner.textContent).toContain(i18n.global.t("ai.skillsReasonNotFound"));
    expect(banner.textContent).not.toContain(i18n.global.t("ai.skillsReasonRootUnavailable"));
    expect(skillBannerButton(container, i18n.global.t("ai.skillsRetry"))).not.toBeUndefined();
    expect(skillBannerButton(container, i18n.global.t("ai.skillsRefresh"))).not.toBeUndefined();
    expect(skillBannerButton(container, i18n.global.t("ai.skillsOpenSettings"))).toBeUndefined();

    // Remove is the documented recovery for this case: it drops the failed id so
    // the stale selection cannot block every later send.
    const remove = Array.from(banner.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.getAttribute("aria-label") === i18n.global.t("common.remove"))!;
    expect(remove).toBeTruthy();
    remove.click();
    await settle();
    expect(skillBanner(container)).toBeNull();
    expect(skillChip(container)).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("re-sends from the banner once the skill is back, and Refresh only re-reads the catalog", async () => {
    configureSkillCatalog();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);
    aiAssistantMountApi.skillCatalog = { defaultRoot: { status: "ok", skills: [] }, customRoot: null };
    await sendPrompt(container, "review this query");
    expect(skillBanner(container)).not.toBeNull();

    // Refresh re-reads the catalog without sending: the failure describes what
    // the request would carry, so it stands until the request is retried.
    const before = aiAssistantMountApi.skillListCalls;
    skillBannerButton(container, i18n.global.t("ai.skillsRefresh"))!.click();
    await settle();
    expect(aiAssistantMountApi.skillListCalls).toBeGreaterThan(before);
    expect(aiAssistantMountApi.runAgentStreamInputs).toEqual([]);
    expect(skillBanner(container)).not.toBeNull();

    // Retry is a real send of the same draft. With the skill back in the
    // catalog it goes through, and the listing (with the tools) rides along.
    aiAssistantMountApi.skillCatalog = { defaultRoot: { status: "ok", skills: [SKILL] }, customRoot: null };
    skillBannerButton(container, i18n.global.t("ai.skillsRetry"))!.click();
    await settle();
    expect(aiAssistantMountApi.runAgentStreamInputs.length).toBe(1);
    expect((aiAssistantMountApi.runAgentStreamInputs[0] as { allowSkills?: boolean }).allowSkills).toBe(true);
    expect(errors.map(String)).toEqual([]);
  });

  it("reports an unavailable root and offers Open Settings only for it", async () => {
    configureSkillCatalog();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);
    await selectSkill(container);

    // The whole default root is gone (removed, disabled, or unreadable) rather
    // than just this skill. That is the one reason with a settings-shaped fix, so
    // it is the one that renders the Open Settings action.
    aiAssistantMountApi.skillCatalog = { defaultRoot: { status: "missing", skills: [] }, customRoot: null };
    await sendPrompt(container, "review this query");

    expect(aiAssistantMountApi.runAgentStreamInputs).toEqual([]);
    const banner = skillBanner(container)!;
    expect(banner.textContent).toContain(i18n.global.t("ai.skillsReasonRootUnavailable"));
    expect(banner.textContent).not.toContain(i18n.global.t("ai.skillsReasonNotFound"));
    expect(skillBannerButton(container, i18n.global.t("ai.skillsOpenSettings"))).not.toBeUndefined();
    expect(errors.map(String)).toEqual([]);
  });

  // Req 12 / 15a: a selection made under an API provider must not leak into a CLI
  // run after the user switches models — the CLI run has no skill tools at all.
  it("sends no skill content to a CLI provider even with a skill selected", async () => {
    configureSkillCatalog();
    aiAssistantMountApi.tauriRuntime = true;
    let panelSettings: ReturnType<typeof useSettingsStore> | undefined;
    const { errors, container } = await mountPanel(true, POSTGRES, (settings) => {
      panelSettings = settings;
      settings.aiConfigs = [
        {
          id: "api",
          name: "Custom",
          provider: "openai-compatible",
          apiKey: "test-key",
          authMethod: "api-key",
          endpoint: "https://example.com/v1",
          model: "test-model",
          apiStyle: "completions",
          isDefault: true,
        },
        {
          id: "cli",
          name: "Claude Code",
          provider: "claude-code-cli",
          apiKey: "",
          authMethod: "api-key",
          endpoint: "",
          model: "",
          apiStyle: "completions",
        },
      ];
      settings.activeModel = { configId: "api", modelId: "test-model" };
    });
    await selectSkill(container);
    expect(skillChip(container)).not.toBeNull();

    // Req 15a: the selection stays visible after the model switch.
    panelSettings!.activeModel = { configId: "cli", modelId: "" };
    await settle();
    expect(skillChip(container)).not.toBeNull();

    await sendPrompt(container, "review this query");

    const custom = aiAssistantMountApi.runAgentStreamCustoms.at(-1) as { skillListing?: string[] } | undefined;
    expect(custom?.skillListing).toBeUndefined();
    expect((aiAssistantMountApi.runAgentStreamInputs.at(-1) as { allowSkills?: boolean }).allowSkills).toBe(false);
    expect(errors.map(String)).toEqual([]);
  });

  // Same-root name collision. Discovery is flat, so this is two directories
  // declaring one frontmatter name; `use_skill` addresses by name + source and
  // therefore can only answer "ambiguous" here. The tool already says so — this
  // marker is how the user learns why and what to do about it.
  it("flags same-root duplicate skill names in the selector and leaves unique names alone", async () => {
    // Control run: distinct names must render no marker and no note, so the
    // assertions below cannot pass vacuously.
    configureSkillCatalog([
      { id: "d-alpha", name: "alpha", description: "first rules" },
      { id: "d-beta", name: "beta", description: "second rules" },
    ]);
    const unique = await mountPanel(true, POSTGRES, configureAiPanel);
    const uniquePopover = await openSkillSelector(unique.container);
    expect(uniquePopover.textContent).toContain("alpha");
    expect(uniquePopover.textContent).toContain("beta");
    expect(uniquePopover.querySelectorAll(".ai-skill-duplicate-name").length).toBe(0);
    expect(uniquePopover.querySelector(".ai-skill-duplicate-note")).toBeNull();
    expect(unique.errors.map(String)).toEqual([]);

    configureSkillCatalog([
      { id: "d-a", name: "sql-review", description: "rules A" },
      { id: "d-b", name: "sql-review", description: "rules B" },
    ]);
    const duplicate = await mountPanel(true, POSTGRES, configureAiPanel);
    const popover = await openSkillSelector(duplicate.container);

    const badges = Array.from(popover.querySelectorAll<HTMLElement>(".ai-skill-duplicate-name"));
    expect(badges.length).toBe(2);
    expect(badges.every((badge) => badge.textContent?.includes(i18n.global.t("ai.skillsDuplicateName")))).toBe(true);
    const note = popover.querySelector(".ai-skill-duplicate-note");
    expect(note?.textContent).toContain(i18n.global.t("ai.skillsDuplicateNameNote"));
    // The advice must name the file the user can actually edit: the collision key is
    // the frontmatter `name`, so renaming the folder would not resolve it. The literal
    // filename is identical in every locale, which makes it the stable property to pin
    // (the rest of the wording is free to change).
    expect(note?.textContent).toContain("SKILL.md");
    expect(duplicate.errors.map(String)).toEqual([]);
  });

  // The counterpart: one name in two *different* roots is resolvable (`use_skill`
  // takes a `source`), so it is normal and must stay unflagged — flagging it would
  // tell the user to rename a skill that works.
  it("does not flag a name shared across roots, where source already separates them", async () => {
    aiAssistantMountApi.skillCatalog = {
      defaultRoot: { status: "ok", skills: [{ id: "d-review", name: "sql-review", description: "default copy" }] },
      customRoot: { status: "ok", skills: [{ id: "c-review", name: "sql-review", description: "custom copy" }] },
    };
    const { errors, container } = await mountPanel(true, POSTGRES, (settings) => {
      configureAiPanel(settings);
      settings.desktopSettings = { ...settings.desktopSettings, custom_ai_skill_root_enabled: true };
    });

    const popover = await openSkillSelector(container);
    // Both groups really rendered their row, so the negative assertion below is
    // about an unflagged collision rather than about a missing catalog.
    expect(popover.textContent).toContain(i18n.global.t("ai.skillsGroupDefault"));
    expect(popover.textContent).toContain(i18n.global.t("ai.skillsGroupCustom"));
    expect(popover.textContent).toContain("default copy");
    expect(popover.textContent).toContain("custom copy");
    expect(popover.querySelectorAll(".ai-skill-duplicate-name").length).toBe(0);
    expect(popover.querySelector(".ai-skill-duplicate-note")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("supports collapsing and expanding selected skill chips to conserve composer space", async () => {
    configureSkillCatalog();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);

    await selectSkill(container);
    expect(container.querySelectorAll(".ai-skill-chip").length).toBe(1);
    const collapseButton = container.querySelector<HTMLButtonElement>(".ai-skills-collapse-toggle");
    expect(collapseButton).not.toBeNull();
    expect(collapseButton?.textContent).toContain(i18n.global.t("ai.skillsCollapse"));
    expect(container.querySelector(".ai-skills-expand-toggle")).toBeNull();

    // Collapse
    collapseButton!.click();
    await settle();

    expect(container.querySelectorAll(".ai-skill-chip").length).toBe(0);
    expect(container.querySelector(".ai-skills-collapse-toggle")).toBeNull();
    const expandButton = container.querySelector<HTMLButtonElement>(".ai-skills-expand-toggle");
    expect(expandButton).not.toBeNull();
    expect(expandButton?.textContent).toContain(i18n.global.t("ai.skillsSelectedCount", { count: 1 }));

    // Expand
    expandButton!.click();
    await settle();

    expect(container.querySelectorAll(".ai-skill-chip").length).toBe(1);
    expect(container.querySelector(".ai-skills-collapse-toggle")).not.toBeNull();
    expect(container.querySelector(".ai-skills-expand-toggle")).toBeNull();
    expect(errors.map(String)).toEqual([]);
  });

  it("displays loaded status in collapsed expand button when skills are loaded", async () => {
    configureSkillCatalog();
    configureSkillRead();
    const { errors, container } = await mountPanel(true, POSTGRES, configureAiPanel);

    await selectSkill(container);
    skillChip(container)!.click();
    await settle();
    expect(skillChip(container)!.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));

    // Collapse
    container.querySelector<HTMLButtonElement>(".ai-skills-collapse-toggle")!.click();
    await settle();

    const expandButton = container.querySelector<HTMLButtonElement>(".ai-skills-expand-toggle");
    expect(expandButton).not.toBeNull();
    expect(expandButton?.textContent).toContain(i18n.global.t("ai.skillsLoadedState"));

    expect(errors.map(String)).toEqual([]);
  });

  it.each([false, true])("docks approvals and clears them on resolution or stop (cancel=%s)", async (cancel) => {
    let emit!: (event: { type: string; [key: string]: unknown }) => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      emit = onEvent;
      await running;
      onEvent({ type: "agent_end" });
      return "Finished";
    };
    aiAssistantMountApi.conversations = [storedConversation({ assistantMode: "agent" })];
    const { container, panelRef, errors } = await mountPanel(true, CONN_A, configureAiPanel);
    panelRef.value!.selectConversationById("conv-a");
    await settle();
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "Test tool approvals";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
    const request = (id: string) => {
      emit({ type: "tool_call_start", tool_call_id: id, tool_name: "plugin__ssh_exec", args: { command: "printf approval_dock_test" } });
      emit({ type: "tool_approval_required", tool_call_id: id, approval_id: id, plugin_name: "Test plugin", plugin_tool: "ssh_exec", connection_name: "ConnA", args: { command: "printf approval_dock_test" }, timeout_secs: 60 });
    };
    try {
      request("done");
      emit({ type: "tool_approval_resolved", tool_call_id: "done", approval_id: "done", outcome: "approved" });
      request("pending");
      emit({ type: "text_delta", delta: "Long streamed response. ".repeat(100) });
      await vi.waitFor(() => expect(container.querySelector("[data-ai-tool-approval-dock]")).not.toBeNull());
      const dock = container.querySelector("[data-ai-tool-approval-dock]")!;
      expect(dock.closest('[data-slot="scroll-area-viewport"]')).toBeNull();
      expect(dock.querySelectorAll("[data-ai-tool-approval]")).toHaveLength(1);
      expect(dock.textContent).toContain("printf approval_dock_test");
      expect(container.querySelectorAll("[data-ai-tool-approval]")).toHaveLength(2);
      const composer = container.querySelector(".ai-prompt-context-container")!;
      expect(dock.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      if (cancel) {
        sendControl(container).click();
      } else {
        emit({ type: "tool_approval_resolved", tool_call_id: "pending", approval_id: "pending", outcome: "denied" });
      }
      await vi.waitFor(() => expect(container.querySelector("[data-ai-tool-approval-dock]")).toBeNull());
      expect(container.querySelectorAll("[data-ai-tool-approval]")).toHaveLength(2);
      if (cancel) {
        const cards = [...container.querySelectorAll("[data-ai-tool-approval]")];
        expect(cards.every((card) => card.querySelector("button") === null)).toBe(true);
        expect(cards.at(-1)?.textContent).toContain(i18n.global.t("ai.toolApproval.status.cancelled"));
        request("late");
        await settle();
        expect(container.querySelector("[data-ai-tool-approval-dock]")).toBeNull();
      }
      expect(errors.map(String)).toEqual([]);
    } finally {
      finish();
      await settle();
    }
  });

  // --- History pinning (#14226) ---

  /** Opens the history popover and returns its content. */
  async function openHistory(container: HTMLElement): Promise<HTMLElement> {
    const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.getAttribute("title") === i18n.global.t("history.title"))!;
    expect(trigger).toBeTruthy();
    trigger.click();
    await settle();
    const popover = container.querySelector<HTMLElement>('[data-slot="popover-content"]');
    expect(popover).not.toBeNull();
    return popover!;
  }

  /** The pin toggle on the history row that shows `title`. */
  function pinButton(popover: HTMLElement, title: string): HTMLButtonElement {
    const button = Array.from(popover.querySelectorAll<HTMLButtonElement>("[data-ai-conversation-pin]")).find((candidate) => candidate.closest("div")?.textContent?.includes(title));
    expect(button, `pin button for ${title}`).toBeTruthy();
    return button!;
  }

  /** The history popover's trigger (opening and closing both go through it). */
  function historyTrigger(container: HTMLElement): HTMLButtonElement {
    const trigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.getAttribute("title") === i18n.global.t("history.title"))!;
    expect(trigger).toBeTruthy();
    return trigger;
  }

  /** The rename pencil on the history row that shows `title`. */
  function renameButton(popover: HTMLElement, title: string): HTMLButtonElement {
    const button = Array.from(popover.querySelectorAll<HTMLButtonElement>("button")).find((candidate) => candidate.getAttribute("title") === i18n.global.t("ai.renameConversation") && candidate.closest("div")?.textContent?.includes(title));
    expect(button, `rename button for ${title}`).toBeTruthy();
    return button!;
  }

  it("groups a pinned conversation above recent ones and persists the pin", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-pinned", title: "Pinned chat", updatedAt: "2026-01-01T00:00:00.000Z", pinned: true, pinnedAt: "2026-01-02T00:00:00.000Z" }), storedConversation({ id: "conv-new", title: "Newest chat", updatedAt: "2026-10-01T00:00:00.000Z" })];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });
    const popover = await openHistory(container);
    const labels = [...popover.querySelectorAll("[data-ai-conversation-group]")].map((element) => element.textContent?.trim());
    expect(labels).toEqual([i18n.global.t("history.pinnedGroup"), i18n.global.t("history.recentGroup")]);
    // The pinned row renders first despite carrying the older timestamp.
    const rowTitles = [...popover.querySelectorAll<HTMLElement>("[data-ai-conversation-pin]")].map((button) => button.closest("div")?.textContent ?? "");
    expect(rowTitles[0]).toContain("Pinned chat");
    expect(rowTitles[1]).toContain("Newest chat");

    // Pin then unpin, asserting each write reaches the backend.
    pinButton(popover, "Newest chat").click();
    await settle();
    expect(aiAssistantMountApi.savedPins.at(-1)).toMatchObject({ id: "conv-new", pinned: true });

    pinButton(popover, "Newest chat").click();
    await settle();
    expect(aiAssistantMountApi.savedPins.at(-1)).toMatchObject({ id: "conv-new", pinned: false });
    expect(errors.map(String)).toEqual([]);
  });

  it("keeps a conversation pinned when a later message snapshot is saved", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", pinned: true, pinnedAt: "2026-09-27T00:00:00.000Z", assistantMode: "ask" })];
    const { container, panelRef, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    panelRef.value!.selectConversationById("conv-a");
    await settle();
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "follow up";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedConversations.length).toBeGreaterThan(0));
    const saved = aiAssistantMountApi.savedConversations.at(-1) as { pinned?: boolean; pinnedAt?: string };
    expect(saved.pinned).toBe(true);
    expect(saved.pinnedAt).toBe("2026-09-27T00:00:00.000Z");
    expect(errors.map(String)).toEqual([]);
  });

  it("restores the newest conversation rather than the pinned one", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-pinned", title: "Pinned chat", updatedAt: "2026-01-01T00:00:00.000Z", pinned: true }), storedConversation({ id: "conv-new", title: "Newest chat", updatedAt: "2026-10-01T00:00:00.000Z" })];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    expect(container.querySelector("[data-tauri-drag-region]")?.textContent?.trim()).toBe("Newest chat");
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: a failed pin write must not roll the whole record back. The
  // snapshot flush that runs before the write has already synced newer content
  // into the list entry, and a wholesale restore would put the stale transcript
  // back — where a later record-based save (a rebind) would persist it.
  it("rolls back only the pin when the pin write fails after a snapshot flush", async () => {
    useToast().dismissToast();
    useToast().message.value = "";
    aiAssistantMountApi.tauriRuntime = true;
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A", assistantMode: "agent" })];
    const { container, panelRef, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    panelRef.value!.selectConversationById("conv-a");
    await settle();

    // Start a streaming run so a run-snapshot flush happens inside the pin write.
    let emit!: (event: { type: string; [key: string]: unknown }) => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      emit = onEvent;
      await running;
      onEvent({ type: "agent_end" });
      return "streamed answer";
    };
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "stream please";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
    emit({ type: "text_delta", delta: "streamed answer" });
    await settle();

    // The pin write itself fails.
    aiAssistantMountApi.pinSaveGate = () => Promise.reject(new Error("disk full"));
    const popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(useToast().message.value).toBe(i18n.global.t("ai.conversationPinFailed")));

    // The snapshot flushed before the failed pin carried the OLD pin, so nothing
    // the pin write did reached disk: the UI and a reload agree.
    const flushed = aiAssistantMountApi.savedRunStateConversations.at(-1)!;
    expect(flushed.pinned).toBe(false);
    expect((flushed.messages as Array<{ content: string }>).some((message) => message.content.includes("streamed answer"))).toBe(true);
    // …and the failed pin never reached disk.
    expect(aiAssistantMountApi.savedPins).toEqual([]);
    // The popover stays open across the failure, so the row is the one the user
    // is looking at: it must show the restored (unpinned) state.
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("false");

    // Retrying succeeds and persists the pin, while the transcript the flush
    // already made durable is still what a later record save carries.
    aiAssistantMountApi.pinSaveGate = undefined;
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedPins.at(-1)?.pinned).toBe(true));
    expect(aiAssistantMountApi.savedPins.at(-1)).toMatchObject({ id: "conv-a", pinned: true });

    finish();
    await settle();
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: with two failed clicks in a row, the second click's "before"
  // value is the first click's never-persisted optimistic value. Rolling back to
  // it (or leaving it) would show a pin that is not on disk.
  it("rolls back to the last persisted pin when consecutive pin writes fail", async () => {
    useToast().dismissToast();
    useToast().message.value = "";
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A" })];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });
    aiAssistantMountApi.pinSaveGate = () => Promise.reject(new Error("disk full"));
    const popover = await openHistory(container);

    // Unpinned on disk. Pin (fails), then unpin (fails again).
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(useToast().message.value).toBe(i18n.global.t("ai.conversationPinFailed")));
    useToast().dismissToast();
    useToast().message.value = "";
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(useToast().message.value).toBe(i18n.global.t("ai.conversationPinFailed")));

    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("false");
    expect(aiAssistantMountApi.savedPins).toEqual([]);
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: the pre-write snapshot flush replaces the list entry with a
  // record carrying the OLD pin. A successful pin must therefore put the
  // optimistic value back, or the row shows unpinned while the DB says pinned —
  // and the next click would try to pin again.
  it("keeps a streaming conversation showing pinned after the pin write succeeds", async () => {
    aiAssistantMountApi.tauriRuntime = true;
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A", assistantMode: "agent" })];
    const { container, panelRef, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    panelRef.value!.selectConversationById("conv-a");
    await settle();

    let emit!: (event: { type: string; [key: string]: unknown }) => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      emit = onEvent;
      await running;
      onEvent({ type: "agent_end" });
      return "streamed answer";
    };
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "stream please";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
    emit({ type: "text_delta", delta: "streamed answer" });
    await settle();

    const popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedPins.at(-1)?.pinned).toBe(true));

    // The row reflects the write that just succeeded, even though the flush that
    // ran before it synced a record with the old pin.
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");
    // A later delta's snapshot carries the now-confirmed pin, so the row stays.
    emit({ type: "text_delta", delta: " still streaming" });
    await settle();
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");

    finish();
    await settle();
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: a snapshot can be scheduled WHILE the pin column write is
  // still in flight — the stream keeps flushing every throttle interval. That
  // snapshot carries the pre-pin value, and its `syncPersistedConversation` must
  // not overwrite what the user is being shown.
  it("keeps the row pinned when a throttled snapshot lands during the pin write", async () => {
    aiAssistantMountApi.tauriRuntime = true;
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A", assistantMode: "agent" })];
    const { container, panelRef, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    panelRef.value!.selectConversationById("conv-a");
    await settle();

    let emit!: (event: { type: string; [key: string]: unknown }) => void;
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    aiAssistantMountApi.runAgentStream = async (onEvent) => {
      emit = onEvent;
      await running;
      onEvent({ type: "agent_end" });
      return "streamed answer";
    };
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "stream please";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
    // Schedules the run's throttled snapshot for the next interval.
    emit({ type: "text_delta", delta: "streamed answer" });
    await settle();

    // Hold the column write open so a throttled snapshot can land behind it.
    let releasePin!: () => void;
    const pinGate = new Promise<void>((resolve) => {
      releasePin = resolve;
    });
    aiAssistantMountApi.pinSaveGate = () => pinGate;
    const popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(1));
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");

    // Let the throttle fire: that snapshot reaches syncPersistedConversation with
    // the pre-pin value while the column write is still pending.
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(aiAssistantMountApi.savedPins).toEqual([]);
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");

    releasePin();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedPins.at(-1)?.pinned).toBe(true));
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");

    finish();
    await settle();
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: reopening the history panel reloads the list from disk. If the
  // pin write is still in flight, that reload returns the pre-pin record, so the
  // reload must merge the displayed pin in — otherwise the row looks unpinned and
  // a second click re-pins instead of undoing the first one.
  it.each([
    { outcome: "succeeds", fails: false, expectedDiskPin: true },
    { outcome: "fails", fails: true, expectedDiskPin: false },
  ])("keeps the pending pin across a panel reopen when the write $outcome", async ({ fails, expectedDiskPin }) => {
    useToast().dismissToast();
    useToast().message.value = "";
    const stale = storedConversation({ id: "conv-a", title: "Chat A" });
    aiAssistantMountApi.conversations = [stale];
    // Every reload answers the OLD disk state, as if the write had not landed yet.
    aiAssistantMountApi.loadConversations = () => Promise.resolve([{ ...stale, pinned: false }]);
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });

    let releasePin!: () => void;
    const pinGate = new Promise<void>((resolve, reject) => {
      releasePin = () => (fails ? reject(new Error("disk full")) : resolve());
    });
    aiAssistantMountApi.pinSaveGate = () => pinGate;

    // Pin, then close the panel while the write is still pending.
    let popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(1));
    const trigger = () => Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.getAttribute("title") === i18n.global.t("history.title"))!;
    trigger().click();
    await settle();

    // Reopen: the reloaded row must still show the pin the user just set.
    popover = await openHistory(container);
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");

    releasePin();
    if (fails) {
      await vi.waitFor(() => expect(useToast().message.value).toBe(i18n.global.t("ai.conversationPinFailed")));
    } else {
      await vi.waitFor(() => expect(aiAssistantMountApi.savedPins.at(-1)?.pinned).toBe(true));
    }
    // Either way the row matches what is now on disk.
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe(String(expectedDiskPin));
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: rapid clicks must reach disk in click order. Without a
  // per-conversation write chain the slower first write lands last and the
  // persisted pin disagrees with what the list shows.
  it("serializes rapid pin clicks so the last click wins on disk", async () => {
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A" })];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    aiAssistantMountApi.pinSaveGate = () => {
      call += 1;
      return call === 1 ? firstGate : Promise.resolve();
    };

    const popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(1));
    // Second click while the first write is still in flight.
    pinButton(popover, "Chat A").click();
    await settle();
    expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(1);

    releaseFirst();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(2));
    expect(aiAssistantMountApi.savedPins.map((record) => record.pinned)).toEqual([true, false]);
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: the confirmed pin cache must not outlive the write that
  // produced it — otherwise a reload can never adopt a pin another window or
  // client changed.
  it("adopts a pin changed elsewhere on the next reload", async () => {
    const conv = storedConversation({ id: "conv-a", title: "Chat A" });
    aiAssistantMountApi.conversations = [conv];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });

    let popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedPins.at(-1)?.pinned).toBe(true));

    // Another window unpins it; the next reload answers that state.
    aiAssistantMountApi.loadConversations = () => Promise.resolve([{ ...conv, pinned: false }]);
    historyTrigger(container).click();
    await settle();
    popover = await openHistory(container);
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("false");
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: a reload that started BEFORE a pin write may answer the
  // pre-write state even though its query ran after the write committed. The
  // write's completion stamp is what keeps the row pinned across that race.
  it("keeps a pin write that finishes while the reload is answering", async () => {
    const conv = storedConversation({ id: "conv-a", title: "Chat A" });
    aiAssistantMountApi.conversations = [conv];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });

    let releasePin!: () => void;
    const pinGate = new Promise<void>((resolve) => {
      releasePin = resolve;
    });
    aiAssistantMountApi.pinSaveGate = () => pinGate;
    let popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(1));

    // Reopen while the write is pending: the reload will answer the pre-pin state.
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    aiAssistantMountApi.loadConversations = () => loadGate.then(() => [{ ...conv, pinned: false }]);
    historyTrigger(container).click();
    await settle();
    popover = await openHistory(container);

    // The write lands after the reload started but before its answer applies.
    releasePin();
    await vi.waitFor(() => expect(aiAssistantMountApi.savedPins.at(-1)?.pinned).toBe(true));
    releaseLoad();
    await settle();
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: a content snapshot owns content fields only. When its save
  // completes after a reload adopted the disk pin (which retires the caches), a
  // stale pin captured at build time must not overwrite the row.
  it("keeps a reloaded pin when an older content snapshot lands afterwards", async () => {
    const stale = storedConversation({ id: "conv-a", title: "Chat A", assistantMode: "ask" });
    aiAssistantMountApi.conversations = [stale];
    const { container, panelRef, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = true;
    });
    panelRef.value!.selectConversationById("conv-a");
    await settle();

    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    aiAssistantMountApi.pinSaveGate = () => saveGate;

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea.ai-conversation-text")!;
    textarea.value = "follow up";
    textarea.dispatchEvent(new Event("input"));
    await settle();
    sendControl(container).click();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted.length).toBeGreaterThan(0));

    // Another window pins it; reopening the panel adopts the disk state and
    // retires the local caches.
    aiAssistantMountApi.loadConversations = () => Promise.resolve([{ ...stale, pinned: true, pinnedAt: "2026-11-26T00:00:00.000Z" }]);
    const popover = await openHistory(container);
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");

    // The delayed snapshot still carries the pre-pin value.
    releaseSave();
    await settle();
    await settle();
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: overlapping history loads must apply in request order. An
  // older answer arriving last must not replace the newer list or retire the
  // caches the newer load established.
  it("ignores a stale history load that resolves after a newer one", async () => {
    const conv = storedConversation({ id: "conv-a", title: "Chat A" });
    aiAssistantMountApi.conversations = [conv];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });

    const pendingLoads: Array<(rows: Array<Record<string, unknown>>) => void> = [];
    aiAssistantMountApi.loadConversations = () =>
      new Promise<Array<Record<string, unknown>>>((resolve) => {
        pendingLoads.push(resolve);
      });

    // Two overlapping loads: open, close, open again.
    let popover = await openHistory(container);
    historyTrigger(container).click();
    await settle();
    popover = await openHistory(container);
    expect(pendingLoads).toHaveLength(2);

    // The NEWER request answers first…
    pendingLoads[1]([{ ...conv, pinned: true, pinnedAt: "2026-11-26T00:00:00.000Z" }]);
    await vi.waitFor(() => expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true"));

    // …and the older one, carrying the pre-pin state, arrives last.
    pendingLoads[0]([{ ...conv, pinned: false }]);
    await settle();
    expect(pinButton(popover, "Chat A").getAttribute("aria-pressed")).toBe("true");
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: a rename must merge only the fields it owns. Its save can be
  // in flight while an earlier pin write fails; the rollback has to survive the
  // rename completing, or the row shows a pin the disk does not carry.
  it("keeps a failed pin's rollback when a rename save is still in flight", async () => {
    useToast().dismissToast();
    useToast().message.value = "";
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A" })];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });

    let rejectPin!: (error: Error) => void;
    const pinGate = new Promise<void>((_, reject) => {
      rejectPin = reject;
    });
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    let call = 0;
    aiAssistantMountApi.pinSaveGate = () => {
      call += 1;
      return call === 1 ? pinGate : renameGate;
    };

    const popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(1));

    // Rename while the pin write is still pending.
    renameButton(popover, "Chat A").click();
    await settle();
    const titleInput = Array.from(popover.querySelectorAll<HTMLInputElement>("input")).find((input) => input.value === "Chat A")!;
    expect(titleInput, "rename input").toBeTruthy();
    titleInput.value = "Chat B";
    titleInput.dispatchEvent(new Event("input"));
    titleInput.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(aiAssistantMountApi.pinSaveStarted).toHaveLength(2));

    // The pin write fails and rolls the row back…
    rejectPin(new Error("disk full"));
    await vi.waitFor(() => expect(useToast().message.value).toBe(i18n.global.t("ai.conversationPinFailed")));
    // …then the rename save completes: it must not resurrect the failed pin.
    releaseRename();
    await vi.waitFor(() => expect(pinButton(popover, "Chat B")).toBeTruthy());
    expect(pinButton(popover, "Chat B").getAttribute("aria-pressed")).toBe("false");
    expect(errors.map(String)).toEqual([]);
  });

  // #14226 review: a pin write whose target row is gone must not be confirmed.
  // The stale row is dropped (and the column-only write never re-inserts it).
  it("drops a row when the backend reports the conversation no longer exists", async () => {
    useToast().dismissToast();
    useToast().message.value = "";
    aiAssistantMountApi.conversations = [storedConversation({ id: "conv-a", title: "Chat A" })];
    const { container, errors } = await mountPanel(true, CONN_A, (settings) => {
      configureAiPanel(settings);
      settings.restoreLastConversation = false;
    });
    aiAssistantMountApi.pinTargetMissing = true;
    const popover = await openHistory(container);
    pinButton(popover, "Chat A").click();
    await vi.waitFor(() => expect(popover.querySelectorAll("[data-ai-conversation-pin]").length).toBe(0));
    expect(aiAssistantMountApi.savedPins).toEqual([]);
    expect(useToast().message.value).not.toBe(i18n.global.t("ai.conversationPinFailed"));
    expect(errors.map(String)).toEqual([]);
  });
});
