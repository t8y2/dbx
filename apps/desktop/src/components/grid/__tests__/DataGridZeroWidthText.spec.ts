// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { compileStyle, parse } from "vue/compiler-sfc";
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
