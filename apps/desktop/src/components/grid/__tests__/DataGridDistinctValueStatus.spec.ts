// @vitest-environment happy-dom
import { computed, createApp, h, nextTick, reactive, ref } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, onTestFinished } from "vitest";
import { useDataGridColumnFilters } from "@/composables/useDataGridColumnFilters";
import zhCN from "@/i18n/locales/zh-CN";
import DataGridDistinctValueStatus from "../DataGridDistinctValueStatus.vue";

it("distinguishes totals, truncated matches, unavailable counts, and loading/error states", async () => {
  const props = reactive({ loading: false, error: "", page: false, search: "", total: 1000 as number | null, shown: 1000, limited: false });
  const host = document.createElement("div");
  const app = createApp(() => h(DataGridDistinctValueStatus, { ...props }));
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } }));
  app.mount(host);
  onTestFinished(() => app.unmount());
  expect(host.textContent).toBe("共 1000 种值");
  Object.assign(props, { total: 1001, limited: true, search: "item" });
  await nextTick();
  expect(host.textContent).toContain("匹配 1001 种值");
  expect(host.textContent).toContain("仅显示前 1000 个值");
  Object.assign(props, { total: null, limited: false });
  await nextTick();
  expect(host.textContent).toBe("已显示 1000 种值");
  Object.assign(props, { total: 0, page: true, search: "  ", shown: 0 });
  await nextTick();
  expect(host.textContent).toBe("当前页共 0 种值");
  props.loading = true;
  await nextTick();
  expect(host.textContent).not.toContain("0 种值");
  Object.assign(props, { loading: false, error: "offline" });
  await nextTick();
  expect(host.textContent).toBe("offline");
});

it("counts page options after matching but before the 500-option slice", () => {
  const rows = [...Array.from({ length: 501 }, (_, i) => [`item${i}`]), [null], [null]];
  const search = ref("");
  let filters!: ReturnType<typeof useDataGridColumnFilters>;
  const app = createApp({
    setup() {
      filters = useDataGridColumnFilters({
        state: { localColumnFilters: ref({}), serverColumnFilters: ref({}), localFilterSearch: search, localFilterOpenColumn: ref(null), localFilterDraft: ref(null) },
        scopeIdentity: computed(() => "items"),
        getResult: () => ({ columns: ["v"], rows }),
        getNewRows: () => [],
        getRowData: (row) => row,
        formatValue: String,
      } as Parameters<typeof useDataGridColumnFilters>[0]);
      return () => null;
    },
  });
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  filters.openLocalFilter(0);
  expect(filters.filterOptionCount.value).toBe(502);
  expect(filters.localFilterOptions.value).toHaveLength(500);
  search.value = "item";
  expect(filters.filterOptionCount.value).toBe(501);
  search.value = ">1";
  expect(filters.filterOptionCount.value).toBe(1);
  expect(filters.localFilterOptions.value).toMatchObject([{ value: null, count: 2 }]);
  search.value = "missing";
  expect(filters.filterOptionCount.value).toBe(0);
});
