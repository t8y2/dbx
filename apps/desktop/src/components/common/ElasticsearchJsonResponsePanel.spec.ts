// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, string>) => (params ? `${key}:${JSON.stringify(params)}` : key) }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      props: { disabled: { type: Boolean, default: false } },
      setup(props, { attrs, slots }) {
        return () => h("button", { ...attrs, disabled: props.disabled }, slots.default?.());
      },
    }),
  };
});

vi.mock("@/components/ui/input", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Input: defineComponent({
      props: { modelValue: { type: String, default: "" } },
      emits: ["update:modelValue"],
      setup(props, { emit, attrs }) {
        return () =>
          h("input", {
            ...attrs,
            value: props.modelValue,
            onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value),
          });
      },
    }),
  };
});

vi.mock("@/components/redis/RedisJsonEditor.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { modelValue: { type: String, required: true }, readOnly: { type: Boolean, default: false } },
      setup(props) {
        return () => h("pre", { "data-redis-json-editor-stub": "", "data-read-only": String(props.readOnly) }, props.modelValue);
      },
    }),
  };
});

vi.mock("@/components/common/TextContentSearchBar.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ setup: () => () => h("div", { "data-text-content-search-bar": "" }) }) };
});

import ElasticsearchJsonResponsePanel from "@/components/common/ElasticsearchJsonResponsePanel.vue";
import { copyToClipboard } from "@/lib/common/clipboard";

function hitsBody(count: number, index = "logs-2026"): string {
  return JSON.stringify({
    took: 3,
    hits: {
      total: { value: count },
      hits: Array.from({ length: count }, (_, i) => ({ _index: index, _id: `doc-${i + 1}`, _source: { n: i + 1 } })),
    },
  });
}

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushUi() {
  for (let index = 0; index < 4; index += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

async function mountPanel(props: Record<string, unknown>, handlers: Record<string, unknown> = {}) {
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(
    defineComponent({
      setup() {
        return () => h(ElasticsearchJsonResponsePanel, { ...props, ...handlers } as any);
      },
    }),
  );
  app.mount(root);
  await flushUi();
  return { root: root as HTMLDivElement, handlers };
}

function listLabels(container: HTMLDivElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[role="option"]')].map((button) => button.textContent?.trim() ?? "");
}

function filterInput(container: HTMLDivElement): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('input[aria-label="esResult.filterPlaceholder"]') as HTMLInputElement;
}

async function typeFilter(container: HTMLDivElement, value: string) {
  const input = filterInput(container);
  input.value = value;
  input.dispatchEvent(new Event("input"));
  await flushUi();
}

function detailText(container: HTMLDivElement): string {
  return container.querySelector("[data-redis-json-editor-stub]")?.textContent ?? "";
}

function copyButton(container: HTMLDivElement): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('button[aria-label="grid.copyJson"]') as HTMLButtonElement;
}

beforeEach(() => {
  vi.mocked(copyToClipboard).mockClear();
});

afterEach(() => {
  app?.unmount();
  root?.remove();
  app = null;
  root = null;
  document.body.innerHTML = "";
});

describe("ElasticsearchJsonResponsePanel document view", () => {
  it("opens search hits in the split document view with the first hit selected", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(3) });

    expect(listLabels(container)).toHaveLength(3);
    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("doc-1");
    expect(detailText(container)).toContain('"n": 1');
    expect(container.querySelector("[data-redis-json-editor-stub]")?.getAttribute("data-read-only")).toBe("true");
  });

  it("switches the detail pane when another hit is selected", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(3) });
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];

    options[2]?.click();
    await flushUi();

    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("doc-3");
    expect(detailText(container)).toContain('"n": 3');
  });

  it("moves the detail pane to the first match when the filtered-out selection disappears", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(3) });

    // doc-1 is selected by default; filtering to doc-3 must not keep showing or copying doc-1.
    await typeFilter(container, "doc-3");

    expect(listLabels(container)).toHaveLength(1);
    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("doc-3");
    expect(detailText(container)).toContain('"n": 3');
    expect(detailText(container)).not.toContain('"n": 1');

    copyButton(container).click();
    await flushUi();
    expect(copyToClipboard).toHaveBeenCalledTimes(1);
    expect(vi.mocked(copyToClipboard).mock.calls[0]?.[0]).toContain('"n": 3');
    expect(vi.mocked(copyToClipboard).mock.calls[0]?.[0]).not.toContain('"n": 1');
  });

  it("clears the detail and disables copying when no document matches the filter", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(3) });

    await typeFilter(container, "missing");

    expect(listLabels(container)).toHaveLength(0);
    expect(container.textContent).toContain("esResult.emptyFilter");
    expect(container.textContent).toContain("esResult.detailEmpty");
    expect(container.querySelector("[data-redis-json-editor-stub]")).toBeNull();
    expect(copyButton(container).disabled).toBe(true);
    copyButton(container).click();
    await flushUi();
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  it("restores the full list and keeps the current selection when the filter is cleared", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(3) });

    await typeFilter(container, "doc-3");
    await typeFilter(container, "");

    expect(listLabels(container)).toHaveLength(3);
    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("doc-3");
    expect(detailText(container)).toContain('"n": 3');
  });

  it("filters by index name as well as by document id", async () => {
    const body = JSON.stringify({
      hits: {
        hits: [
          { _index: "logs-a", _id: "a-1", _source: {} },
          { _index: "metrics-b", _id: "m-1", _source: {} },
        ],
      },
    });
    const { root: container } = await mountPanel({ status: 200, body });

    await typeFilter(container, "metrics");

    expect(listLabels(container)).toHaveLength(1);
    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("m-1");
  });

  it("requests the next page and resets the selection when the page changes", async () => {
    const onPaginate = vi.fn();
    const state = reactive({ status: 200, body: hitsBody(50), canPaginate: true, pageOffset: 0, pageLimit: 50 });
    root = document.createElement("div");
    document.body.appendChild(root);
    app = createApp(
      defineComponent({
        setup() {
          return () => h(ElasticsearchJsonResponsePanel, { ...state, onPaginate });
        },
      }),
    );
    app.mount(root);
    await flushUi();
    const container = root as HTMLDivElement;

    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    buttons.find((button) => button.textContent === "esResult.next")?.click();
    await flushUi();
    expect(onPaginate).toHaveBeenCalledWith(50, 50);

    // A different page starts from its first hit.
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    options[4]?.click();
    await flushUi();
    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("doc-5");

    state.pageOffset = 50;
    await flushUi();
    const [firstOption] = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(firstOption?.textContent).toContain("doc-1");
    expect(container.querySelector('[data-document-active="true"]')?.textContent).toContain("doc-1");
    expect(detailText(container)).toContain('"n": 1');
  });

  it("hides pagination when the caller cannot re-run the query", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2) });

    expect(container.textContent).not.toContain("esResult.next");
  });

  it("keeps large integers intact in the detail pane", async () => {
    const body = '{"hits":{"hits":[{"_id":"big","_source":{"n":9007199254740993}}]}}';
    const { root: container } = await mountPanel({ status: 200, body });

    expect(detailText(container)).toContain("9007199254740993");
  });
});

describe("ElasticsearchJsonResponsePanel view switching", () => {
  it("falls back to the JSON view when the body has no search hits", async () => {
    const { root: container } = await mountPanel({ status: 200, body: '{"acknowledged":true}' });

    expect(container.querySelector('[role="option"]')).toBeNull();
    expect(detailText(container)).toContain('"acknowledged": true');
    expect(container.textContent).not.toContain("mongo.documentView");
  });

  it("hides its own view switch when the result toolbar drives the view", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2), view: "document", hideViewSwitch: true });

    expect(container.querySelector('[role="option"]')).not.toBeNull();
    expect(container.textContent).not.toContain("redis.rawContent");
    expect(container.textContent).not.toContain("mongo.documentView");
  });

  it("renders the JSON view when it is controlled to json", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2), view: "json", hideViewSwitch: true });

    expect(container.querySelector('[role="option"]')).toBeNull();
    expect(detailText(container)).toContain('"doc-1"');
    expect(detailText(container)).toContain('"doc-2"');
  });

  it("switches views itself and does not emit update:view when uncontrolled", async () => {
    const onUpdateView = vi.fn();
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2), onUpdateView });
    const jsonButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "redis.jsonView");

    jsonButton?.click();
    await flushUi();

    expect(onUpdateView).not.toHaveBeenCalled();
    expect(container.querySelector('[role="option"]')).toBeNull();
    expect(detailText(container)).toContain('"doc-2"');
  });

  it("emits update:view instead of mutating a controlled view", async () => {
    const onUpdateView = vi.fn();
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2), view: "document", "onUpdate:view": onUpdateView });
    const jsonButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "redis.jsonView");

    jsonButton?.click();
    await flushUi();

    expect(onUpdateView).toHaveBeenCalledWith("json");
    // The owner decides when to apply the change, so the document view stays until then.
    expect(listLabels(container)).toHaveLength(2);
  });

  it("hides the in-panel switch when the toolbar owns it", async () => {
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2), view: "document", hideViewSwitch: true });

    expect(container.textContent).not.toContain("redis.jsonView");
    expect(listLabels(container)).toHaveLength(2);
  });

  it("offers a table button when canShowTable is set", async () => {
    const onShowTable = vi.fn();
    const { root: container } = await mountPanel({ status: 200, body: hitsBody(2), canShowTable: true, onShowTable });
    const tableButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "tabs.tableData");

    expect(tableButton).toBeDefined();
    tableButton?.click();
    await flushUi();
    expect(onShowTable).toHaveBeenCalledTimes(1);
  });
});
