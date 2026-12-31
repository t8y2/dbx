// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import type { QueryResult } from "@/types/database";
import SundbSequenceDialog from "../SundbSequenceDialog.vue";

async function mountEditor(options: { read_only?: boolean; is_production?: boolean } = {}) {
  const pinia = createPinia();
  const saved = vi.fn();
  const app = createApp({ render: () => h(SundbSequenceDialog, { open: true, connectionId: "s", database: "db", schema: "APP", name: "S", onSaved: saved }) })
    .use(pinia)
    .use(i18n);
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "s", db_type: "sundb", name: "Sun", host: "localhost", port: 22581, username: "APP", password: "", ...options }];
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(store, "invalidateMetadataCache").mockImplementation(() => {});
  const confirmation = vi.spyOn(useProductionSafetyStore(pinia), "requestConfirmation").mockResolvedValue(false);
  const data = {
    SEQUENCE_SCHEMA: "APP",
    SEQUENCE_NAME: "S",
    SEQUENCE_OWNER: "APP",
    DBX_USER: "APP",
    LAST_NUMBER: "583180",
    MIN_VALUE: "1",
    MAX_VALUE: "9223372036854775807",
    INCREMENT_BY: "1",
    CACHE_SIZE: "20",
    CYCLE_FLAG: "N",
    ORDER_FLAG: "N",
    COMMENTS: "test",
    START_VALUE: "1",
    CREATED_TIME: "2026-01-01",
  };
  const writes: string[] = [];
  vi.spyOn(api, "executeQuery").mockImplementation(async (_conn, _db, sql) => {
    if (!sql.startsWith("SELECT")) {
      writes.push(sql);
      if (sql.startsWith("COMMENT")) throw new Error("comment failed");
    }
    return { columns: Object.keys(data), rows: [Object.values(data)] } as QueryResult;
  });
  vi.spyOn(api, "getObjectSource").mockResolvedValue({ schema: "APP", name: "S", object_type: "SEQUENCE", source: 'CREATE SEQUENCE "APP"."S" START WITH 1 INCREMENT BY 1 MINVALUE 1 MAXVALUE 999 NO CYCLE CACHE 20;', editable: false });
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    app.unmount();
    vi.restoreAllMocks();
  });
  const field = (id: string) => document.querySelector<HTMLInputElement>("#sun-" + id)!;
  const button = (key: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((el) => el.textContent?.includes(key === "DDL" ? key : i18n.global.t(key)))!;
  await vi.waitFor(() => expect(field("seq-value")?.value).toBe("583180"));
  async function edit(id: string, value: string) {
    const el = field(id);
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    await nextTick();
  }
  async function click(key: string) {
    button(key).click();
    await nextTick();
  }
  return { data, writes, field, button, edit, click, confirmation, saved };
}
it("preserves edits across refresh, previews only the cache and saves via Ctrl+S", async () => {
  const { field, button, edit, data, writes, saved, click } = await mountEditor();
  expect(button("common.save").disabled).toBe(true);
  expect(field("maxValue").value).toBe("9223372036854775807");
  await edit("cacheSize", "55");
  data.LAST_NUMBER = "583200";
  await click("common.refresh");
  await vi.waitFor(() => expect(field("seq-value").value).toBe("583200"));
  expect(field("cacheSize").value).toBe("55");
  await click("toolbar.previewSql");
  expect(document.querySelector("pre")?.textContent).toContain("CACHE 55;");
  field("cacheSize").dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  expect(writes).toEqual(['ALTER SEQUENCE "APP"."S"\n  CACHE 55']);
});
it("requires explicit reset confirmation and blocks a stale reset", async () => {
  const { edit, click, data, writes, button } = await mountEditor();
  await edit("seq-value", "600000");
  await click("common.save");
  expect(writes).toEqual([]);
  await click("common.cancel");
  expect(writes).toEqual([]);
  await click("common.save");
  data.LAST_NUMBER = "583200";
  await click("postgresSequence.restart");
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain(i18n.global.t("sundbSequence.conflict")));
  expect(writes).toEqual([]);
  expect(button("common.save").disabled).toBe(true);
});
it("does not replay a reset if the comment fails after ALTER", async () => {
  const { edit, click, writes, button } = await mountEditor();
  await edit("seq-value", "600000");
  await edit("comment", "new");
  await click("common.save");
  await click("postgresSequence.restart");
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("comment failed"));
  expect(writes).toEqual(['ALTER SEQUENCE "APP"."S"\n  RESTART WITH 600000', `COMMENT ON SEQUENCE "APP"."S" IS 'new'`]);
  expect(button("common.save").disabled).toBe(true);
});
it("respects read-only connections and exposes the original DDL", async () => {
  const { field, button, click, writes } = await mountEditor({ read_only: true });
  expect(field("seq-value").readOnly).toBe(true);
  expect(field("increment").readOnly).toBe(true);
  expect(button("common.save").disabled).toBe(true);
  await click("DDL");
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toContain("START WITH 1"));
  expect(writes).toEqual([]);
});
it("honors the production confirmation result even after the local reset prompt", async () => {
  const { edit, click, writes, confirmation } = await mountEditor({ is_production: true });
  await edit("seq-value", "600000");
  await click("common.save");
  await click("postgresSequence.restart");
  await vi.waitFor(() => expect(confirmation).toHaveBeenCalledTimes(1));
  expect(writes).toEqual([]);
});

it("keeps reset edits through a refresh and allows per-field and full undo without executing SQL", async () => {
  const { edit, click, field, button, data, writes } = await mountEditor();
  await edit("seq-value", "600000");
  await edit("cacheSize", "33");
  data.LAST_NUMBER = "583201";
  await click("common.refresh");
  await vi.waitFor(() => expect(field("cacheSize").readOnly).toBe(false));
  expect(field("seq-value").value).toBe("600000");
  document.querySelector<HTMLButtonElement>("#sun-seq-value + button")!.click();
  await vi.waitFor(() => expect(field("seq-value").value).toBe("583201"));
  expect(field("cacheSize").value).toBe("33");
  await click("sundbSequence.undo");
  expect(field("cacheSize").value).toBe("20");
  expect(button("common.save").disabled).toBe(true);
  expect(writes).toEqual([]);
});
