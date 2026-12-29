// @vitest-environment happy-dom
import { createApp, h, nextTick, shallowRef, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, it, expect, vi } from "vitest";
import * as api from "@/lib/backend/api";
import { loadForeignKeyChoices, type ForeignKeyLookup } from "@/lib/dataGrid/foreignKeyPicker";
import type { ColumnInfo } from "@/types/database";
import ForeignKeyCellPicker from "../ForeignKeyCellPicker.vue";
vi.mock("@/lib/backend/api", () => ({ getColumns: vi.fn() }));
vi.mock("@/lib/dataGrid/foreignKeyPicker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/dataGrid/foreignKeyPicker")>()), loadForeignKeyChoices: vi.fn() }));
const lookup: ForeignKeyLookup = { connectionId: "c1", database: "demo", schema: "public", tableName: "artists", columnName: "id", databaseType: "postgres", editing: { rowId: 1, col: 0 } };
const columns = [
  { name: "id", data_type: "BIGINT" },
  { name: "name", data_type: "VARCHAR" },
] as ColumnInfo[];
let app: App;
function mount() {
  const current = shallowRef(lookup);
  const onChoose = vi.fn(),
    onActive = vi.fn();
  app = createApp({ render: () => h(ForeignKeyCellPicker, { lookup: current.value, onChoose, onActive }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  app.mount(document.body.appendChild(document.createElement("div")));
  return { current, onChoose, onActive, open: () => document.querySelector<HTMLButtonElement>("[data-fk-picker-trigger]")!.click() };
}
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
  vi.resetAllMocks();
});
describe("ForeignKeyCellPicker", () => {
  it("loads on demand, emits the real key for a duplicate name, and releases the blur guard", async () => {
    vi.mocked(api.getColumns).mockResolvedValue(columns);
    vi.mocked(loadForeignKeyChoices).mockResolvedValue({
      items: [
        { key: 1, label: "Sam" },
        { key: "002", label: "Sam" },
      ],
      hasMore: false,
    });
    const { open, onChoose, onActive } = mount();
    expect(api.getColumns).not.toHaveBeenCalled();
    open();
    await vi.waitFor(() => expect(document.querySelectorAll("[data-fk-choice]")).toHaveLength(2));
    expect(onActive).toHaveBeenCalledWith(lookup, true);
    expect(api.getColumns).toHaveBeenCalledWith("c1", "demo", "public", "artists", undefined);
    document.querySelectorAll<HTMLButtonElement>("[data-fk-choice]")[1]!.click();
    expect(onChoose).toHaveBeenCalledWith(lookup, "002");
    expect(onActive).toHaveBeenLastCalledWith(lookup, false);
  });
  it("closes on Escape without choosing a key", async () => {
    vi.mocked(api.getColumns).mockResolvedValue(columns);
    vi.mocked(loadForeignKeyChoices).mockResolvedValue({ items: [{ key: 1, label: "Sam" }], hasMore: false });
    const { open, onActive, onChoose } = mount();
    open();
    await vi.waitFor(() => expect(document.querySelector("[data-fk-choice]")).toBeTruthy());
    document.querySelector("[data-fk-choice]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await nextTick();
    expect(onActive).toHaveBeenLastCalledWith(lookup, false);
    expect(onChoose).not.toHaveBeenCalled();
  });
  it("discards late metadata after changing cells or connections", async () => {
    let done!: (value: ColumnInfo[]) => void;
    vi.mocked(api.getColumns).mockReturnValue(
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    const { current, open, onActive } = mount();
    open();
    await nextTick();
    current.value = { ...lookup, connectionId: "c2" };
    await nextTick();
    done(columns);
    await nextTick();
    expect(onActive).toHaveBeenLastCalledWith(lookup, false);
    expect(loadForeignKeyChoices).not.toHaveBeenCalled();
  });
  it("clears previous results immediately while typing and ignores old responses", async () => {
    vi.mocked(api.getColumns).mockResolvedValue(columns);
    let done!: (value: Awaited<ReturnType<typeof loadForeignKeyChoices>>) => void;
    vi.mocked(loadForeignKeyChoices)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          done = resolve;
        }),
      )
      .mockResolvedValueOnce({ items: [{ key: 3, label: "new" }], hasMore: false });
    const { open } = mount();
    open();
    await vi.waitFor(() => expect(document.querySelector("input[type=search]")).not.toBeNull());
    const input = document.querySelector<HTMLInputElement>("input[type=search]")!;
    input.value = "new";
    input.dispatchEvent(new Event("input"));
    done({ items: [{ key: 2, label: "stale" }], hasMore: false });
    await nextTick();
    expect(document.querySelector("[data-fk-choice]")).toBeNull();
    await vi.waitFor(() => expect(document.querySelector("[data-fk-choice]")?.textContent).toContain("new"));
  });
});
