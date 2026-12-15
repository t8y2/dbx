// @vitest-environment happy-dom

import { createApp, nextTick } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import zhCN from "@/i18n/locales/zh-CN";
import XlsxHeaderDialog from "../XlsxHeaderDialog.vue";
import type { XlsxExportOptions } from "@/lib/export/xlsxHeader";

describe("XlsxHeaderDialog", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("emits cancel when the built-in close button dismisses the dialog", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let cancelCount = 0;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      onCancel: () => {
        cancelCount += 1;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();

    document.querySelector<HTMLElement>('[data-slot="dialog-close"]')!.click();
    await nextTick();

    expect(cancelCount).toBe(1);
    app.unmount();
  });

  it("emits the selected header mode and filter option", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let selectedOptions: { headerMode: string; autoFilter: boolean } | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      onConfirm: (options: { headerMode: string; autoFilter: boolean }) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();

    document.querySelector<HTMLInputElement>('input[value="name-comment"]')!.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    await nextTick();

    expect(selectedOptions).toEqual({ headerMode: "name-comment", autoFilter: false });
    app.unmount();
  });

  it("selects queued execution in the existing options confirmation, defaulting to immediate", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let selectedOptions: XlsxExportOptions | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      showExecutionMode: true,
      onConfirm: (options: XlsxExportOptions) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[value="immediate"]')!.checked).toBe(true);
    document.querySelector<HTMLInputElement>('input[value="queued"]')!.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    await nextTick();
    expect(selectedOptions).toEqual({ headerMode: "name", autoFilter: false, executionMode: "queued" });
    app.unmount();
  });

  it("initializes from the supplied default and allows a one-off override", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    let selectedOptions: XlsxExportOptions | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      showExecutionMode: true,
      initialExecutionMode: "queued",
      onConfirm: (options: XlsxExportOptions) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('input[value="queued"]')!.checked).toBe(true);
    document.querySelector<HTMLInputElement>('input[value="immediate"]')!.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    expect(selectedOptions?.executionMode).toBe("immediate");
    app.unmount();
  });

  it("keeps per-task reading options collapsed and emits the edited batch values", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    let selectedOptions: XlsxExportOptions | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      defaultBatchSize: 2000,
      tableCount: 3,
      onConfirm: (options: XlsxExportOptions) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();
    const settings = document.querySelector<HTMLDetailsElement>("[data-export-advanced]")!;
    expect(settings.open).toBe(false);
    settings.open = true;
    const [rows, tables] = settings.querySelectorAll<HTMLInputElement>('input[type="number"]');
    expect(rows!.value).toBe("2000");
    expect(tables!.value).toBe("1");
    for (const [input, value] of [
      [rows!, "455"],
      [tables!, "2"],
    ] as const) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
    }
    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    expect(selectedOptions).toMatchObject({ batchSize: 455, concurrency: 2 });
    app.unmount();
  });

  it("offers an export scope choice for partial query results and emits the chosen scope", async () => {
    i18n.global.locale.value = "en";
    const container = document.createElement("div");
    document.body.appendChild(container);
    let selectedOptions: XlsxExportOptions | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      showExportScope: true,
      loadedRowCount: 100,
      onConfirm: (options: XlsxExportOptions) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();

    const scopeSection = document.querySelector("[data-xlsx-export-scope]")!;
    expect(scopeSection).toBeTruthy();
    expect(document.querySelector<HTMLInputElement>('input[value="all"]')!.checked).toBe(true);
    expect(scopeSection.textContent).toContain("re-executes the query on the database");

    document.querySelector<HTMLInputElement>('input[value="loaded"]')!.click();
    await nextTick();
    expect(scopeSection.textContent).toContain("without re-running the query on the database");

    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    await nextTick();
    expect(selectedOptions).toEqual({ headerMode: "name", autoFilter: false, exportScope: "loaded" });
    app.unmount();
  });

  it("explains the include filters option with a help tooltip that does not toggle the checkbox", async () => {
    const previousLocale = i18n.global.locale.value;
    i18n.global.setLocaleMessage("zh-CN", zhCN);
    i18n.global.locale.value = "zh-CN";
    const container = document.createElement("div");
    document.body.appendChild(container);
    let selectedOptions: XlsxExportOptions | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      onConfirm: (options: XlsxExportOptions) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();

    const hint = "在导出的 Excel 表头添加筛选下拉按钮，不改变导出的数据。";
    const option = document.querySelector<HTMLElement>("[data-xlsx-include-auto-filter]")!;
    const help = option.querySelector<HTMLButtonElement>(`button[aria-label="${hint}"]`);
    expect(help).toBeTruthy();
    expect(help!.type).toBe("button");
    const checkbox = option.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

    help!.click();
    await nextTick();
    expect(checkbox.checked).toBe(false);

    checkbox.click();
    await nextTick();
    expect(checkbox.checked).toBe(true);

    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    await nextTick();
    expect(selectedOptions?.autoFilter).toBe(true);
    app.unmount();
    i18n.global.locale.value = previousLocale;
  });

  it("allows queued and concurrent table exports when per-query batches are unavailable", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    let selectedOptions: XlsxExportOptions | undefined;
    const app = createApp(XlsxHeaderDialog, {
      open: true,
      showExecutionMode: true,
      tableCount: 3,
      onConfirm: (options: XlsxExportOptions) => {
        selectedOptions = options;
      },
    });
    app.use(i18n);
    app.mount(container);
    await nextTick();

    const settings = document.querySelector<HTMLDetailsElement>("[data-export-advanced]")!;
    settings.open = true;
    const inputs = settings.querySelectorAll<HTMLInputElement>('input[type="number"]');
    expect(inputs).toHaveLength(1);
    const concurrency = inputs[0]!;
    expect(concurrency.max).toBe("3");
    concurrency.value = "2";
    concurrency.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLInputElement>('input[value="queued"]')!.click();
    await nextTick();
    document.querySelector<HTMLButtonElement>("[data-xlsx-header-confirm]")!.click();
    expect(selectedOptions).toEqual({ headerMode: "name", autoFilter: false, executionMode: "queued", concurrency: 2 });
    app.unmount();
  });
});
