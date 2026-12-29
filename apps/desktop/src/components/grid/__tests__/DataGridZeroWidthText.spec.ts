// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { EditorView } from "@codemirror/view";
import { compileStyle, parse } from "vue/compiler-sfc";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import DataGridDetailDialogs from "../DataGridDetailDialogs.vue";
import DataGridMongoJsonPreview from "../DataGridMongoJsonPreview.vue";
import DataGridRowJsonPreview from "../DataGridRowJsonPreview.vue";
import DataGridZeroWidthText from "../DataGridZeroWidthText.vue";
import source from "../DataGridZeroWidthText.vue?raw";

it("深色样式编译后只命中标记，不能给根节点或工具栏着色", () => {
  const filename = "DataGridZeroWidthText.vue";
  const { styles } = parse(source, { filename }).descriptor;
  const sheet = new CSSStyleSheet();
  expect(styles).toHaveLength(1);
  for (const style of styles) {
    const { code, errors } = compileStyle({ filename, id: "data-v-test", source: style.content, scoped: style.scoped });
    expect(errors).toEqual([]);
    sheet.replaceSync(code);
    const root = document.createElement("div");
    root.innerHTML = '<div class="dark"><button></button><div class="data-grid--dark"><span data-v-test>普通</span><span data-v-test class="data-grid-zero-width-marker"></span></div></div>';
    const marker = root.querySelector(".data-grid-zero-width-marker");
    const rules = Array.from(sheet.cssRules, (rule) => (rule as CSSStyleRule).selectorText);
    expect(rules.some((selector) => selector.includes(".dark"))).toBe(true);
    expect(rules.some((selector) => selector.includes(".data-grid--dark"))).toBe(true);
    for (const selector of rules) {
      expect(Array.from(root.querySelectorAll(selector.split("::")[0]!)), selector).toEqual([marker]);
    }
  }
});

it("复用单元格时只标记真实控制字符，选区文本保留原值", async () => {
  const text = ref("前\u200B\uFEFF后");
  const host = document.createElement("div");
  const app = createApp(() => h(DataGridZeroWidthText, { text: text.value }));
  app.mount(host);
  try {
    const codes = () => Array.from(host.querySelectorAll("[data-zero-width-code]"), (node) => node.getAttribute("data-zero-width-code"));
    expect(codes()).toEqual(["U+200B", "U+FEFF"]);
    expect(host.textContent).toBe(text.value);
    text.value = "普通 U+200B";
    await nextTick();
    expect(codes()).toEqual([]);
    expect(host.textContent).toBe(text.value);
    text.value = "前\u2060后";
    await nextTick();
    expect(codes()).toEqual(["U+2060"]);
  } finally {
    app.unmount();
  }
});

it("MongoDB 侧栏切换代码和截断预览时跟随零宽开关", async () => {
  const text = '{"name":"左\u200B右"}';
  const code = ref(true);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(DataGridMongoJsonPreview, { text, usesCodeEditor: code.value, resizing: false, scope: "selected" }));
  const pinia = createPinia();
  app.use(pinia);
  app.use(i18n);
  const settings = useSettingsStore(pinia);
  app.mount(host);
  try {
    for (const useCode of [true, false]) {
      code.value = useCode;
      for (const enabled of [false, true, false]) {
        settings.editorSettings.dataGridShowZeroWidthChars = enabled;
        await nextTick();
        await vi.waitFor(() => {
          const content = host.querySelector<HTMLElement>(useCode ? ".cm-content" : "pre")!;
          expect(content).toBeTruthy();
          expect(content.querySelectorAll('[data-zero-width-code="U+200B"]')).toHaveLength(enabled ? 1 : 0);
          expect(useCode ? EditorView.findFromDOM(content)?.state.doc.toString() : content.textContent).toBe(text);
        });
      }
    }
  } finally {
    app.unmount();
    host.remove();
  }
});

it("行 JSON 和文档 JSON 预览切换零宽标记时保留原文", async () => {
  const value = "左\u200B右";
  const json = JSON.stringify({ name: value });
  const fields = [{ columnIndex: 0, column: "name", value, text: json, comment: "", isTruncated: false }];
  const show = ref(false);
  const host = document.createElement("div");
  document.body.append(host);
  const noop = () => {};
  const app = createApp(() => [
    h(DataGridRowJsonPreview, { fields, previewHint: String, showZeroWidthChars: show.value }),
    h(DataGridDetailDialogs, {
      rowOpen: true,
      rowDetail: { rowNumber: 1, rowId: 0, fields: [] },
      columnDetail: null,
      rowDocumentJson: json,
      showZeroWidthChars: show.value,
      typeColorClass: () => "",
      openImagePreview: noop,
      copyRowDetailFieldValue: noop,
      copyColumnDetailFieldValue: noop,
      copyRowDetailJson: noop,
      copyRowDetailTsv: noop,
      copyColumnDetailJson: noop,
      copyColumnDetailTsv: noop,
      copyColumnDetailColumnName: noop,
    }),
  ]);
  app.use(createPinia());
  app.use(i18n);
  app.mount(host);
  try {
    await nextTick();
    const tab = await vi.waitFor(() => {
      const node = document.querySelectorAll<HTMLButtonElement>("[data-row-detail-view-tabs] button")[1];
      expect(node).toBeTruthy();
      return node!;
    });
    tab.click();
    for (const enabled of [false, true, false]) {
      show.value = enabled;
      await nextTick();
      await vi.waitFor(() => {
        const content = document.querySelector<HTMLElement>("[data-row-detail-document-json] .cm-content")!;
        expect(content).toBeTruthy();
        const marker = '[data-zero-width-code="U+200B"]';
        expect(host.querySelectorAll(marker)).toHaveLength(enabled ? 1 : 0);
        expect(content.querySelectorAll(marker)).toHaveLength(enabled ? 1 : 0);
        expect(EditorView.findFromDOM(content)?.state.doc.toString()).toBe(json);
      });
    }
  } finally {
    app.unmount();
    host.remove();
  }
});
