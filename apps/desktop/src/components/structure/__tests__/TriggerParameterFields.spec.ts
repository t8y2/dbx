// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it } from "vitest";
import TriggerParameterFields from "../TriggerParameterFields.vue";
import type { DatabaseType } from "@/types/database";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

function mountFields(databaseType: DatabaseType, initialTiming: string, initialEvent: string, props: { disabled?: boolean; level?: string; view?: boolean } = {}) {
  const timing = ref(initialTiming);
  const event = ref(initialEvent);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TriggerParameterFields, { databaseType, ...props, timing: timing.value, event: event.value, "onUpdate:timing": (value) => (timing.value = value), "onUpdate:event": (value) => (event.value = value) }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  mounted.push({ app, host });
  const input = (text: string) => [...host.querySelectorAll("label")].find((label) => label.textContent?.trim() === text)?.querySelector("input");
  return { host, input, timing, event };
}

describe("trigger parameters", () => {
  it.each(["mysql", "goldendb", "starrocks", "databend", "gbase", "transwarp"] as const)("keeps %s row-level and limits an event to one selection", async (databaseType) => {
    const { host, input, timing, event } = mountFields(databaseType, "BEFORE", "INSERT");
    expect(input("INSERT")?.type).toBe("radio");
    expect(host.textContent).toContain("FOR EACH ROW");
    expect(input("FOR EACH STATEMENT")).toBeUndefined();
    input("AFTER")!.click();
    input("DELETE")!.click();
    await nextTick();
    expect([timing.value, event.value]).toEqual(["AFTER", "DELETE"]);
  });

  it.each([
    ["oracle", "BEFORE EACH ROW", "INSERT OR UPDATE", "INSERT OR UPDATE OR DELETE"],
    ["sqlserver", "AFTER", "INSERT, UPDATE", "INSERT, UPDATE, DELETE"],
  ] as const)("serializes multi-event selections for %s", async (dialect, initialTiming, initialEvent, expected) => {
    const { input, timing, event } = mountFields(dialect, initialTiming, initialEvent);
    expect(input("INSERT")?.type).toBe("checkbox");
    input("DELETE")!.click();
    await nextTick();
    expect(event.value).toBe(expected);
    if (dialect === "oracle") {
      input("FOR EACH STATEMENT")!.click();
      await nextTick();
      expect(timing.value).toBe("BEFORE STATEMENT");
    } else {
      expect(input("INSTEAD OF")).toBeDefined();
      expect(input("BEFORE")).toBeUndefined();
    }
  });

  it.each([
    ["a SQL Server view", "sqlserver", true, "INSTEAD OF", ["INSTEAD OF"]],
    ["an Oracle noneditioning view", "oracle", true, "INSTEAD OF", ["INSTEAD OF"]],
    ["an Oracle editioning view", "oracle", false, "BEFORE EACH ROW", ["BEFORE", "AFTER"]],
    ["an IRIS view", "iris", true, "INSTEAD OF", ["INSTEAD OF"]],
    ["a YashanDB view", "yashandb", true, "INSTEAD OF", ["INSTEAD OF"]],
  ] as const)("shows the timing options for %s", (_target, databaseType, view, initialTiming, expected) => {
    const { host } = mountFields(databaseType, initialTiming, "INSERT", { view });
    const radios = [...host.querySelectorAll<HTMLInputElement>('fieldset:first-child input[type="radio"]')];
    expect(radios.map((radio) => radio.parentElement?.textContent?.trim())).toEqual(expected);
    expect(radios[0]?.checked).toBe(true);
  });

  it("keeps a bare Dameng INSTEAD OF trigger row-level without changing the draft", async () => {
    const { input, timing } = mountFields("dameng", "INSTEAD OF", "INSERT", { view: true });
    expect(input("INSTEAD OF")?.checked).toBe(true);
    expect(input("FOR EACH ROW")?.checked).toBe(true);
    expect(input("FOR EACH STATEMENT")).toBeUndefined();
    input("FOR EACH ROW")!.dispatchEvent(new Event("change"));
    await nextTick();
    expect(timing.value).toBe("INSTEAD OF");
  });

  it("keeps bare Dameng BEFORE and AFTER timings statement-level", async () => {
    const { input, timing } = mountFields("dameng", "BEFORE", "INSERT");
    expect(input("FOR EACH STATEMENT")?.checked).toBe(true);
    input("AFTER")!.click();
    await nextTick();
    expect(timing.value).toBe("AFTER STATEMENT");
  });

  it.each(["BEFORE", "INSTEAD"])("shows the Xugu timing %s and its separately reported level", (rawTiming) => {
    const { host, timing } = mountFields("xugu", rawTiming, "INSERT OR UPDATE", { level: "FOR STATEMENT" });
    expect(host.querySelectorAll('input[type="radio"], input[type="checkbox"]')).toHaveLength(0);
    expect(host.textContent).toContain("FOR STATEMENT");
    expect(host.textContent).not.toContain("FOR EACH ROW");
    expect(timing.value).toBe(rawTiming);
  });

  it("preserves column-qualified events and shows read-only metadata without changing it", () => {
    const { input, host, timing, event } = mountFields("oracle", "COMPOUND", 'UPDATE OF "Status"', { disabled: true });
    expect(input("UPDATE")).toBeUndefined();
    expect([...host.querySelectorAll("input")].map((field) => field.value)).toEqual(["COMPOUND", 'UPDATE OF "Status"']);
    expect([...host.querySelectorAll("fieldset")].every((field) => field.disabled)).toBe(true);
    expect([timing.value, event.value]).toEqual(["COMPOUND", 'UPDATE OF "Status"']);
  });
});
