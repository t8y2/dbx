// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it } from "vitest";
import TriggerParameterFields from "../TriggerParameterFields.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

function mountFields(dialect: string, initialTiming: string, initialEvent: string, disabled = false) {
  const timing = ref(initialTiming);
  const event = ref(initialEvent);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(TriggerParameterFields, { dialect, disabled, timing: timing.value, event: event.value, "onUpdate:timing": (value) => (timing.value = value), "onUpdate:event": (value) => (event.value = value) }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  mounted.push({ app, host });
  const input = (text: string) => [...host.querySelectorAll("label")].find((label) => label.textContent?.trim() === text)?.querySelector("input");
  return { host, input, timing, event };
}

describe("trigger parameters", () => {
  it("keeps MySQL row-level and limits an event to one selection", async () => {
    const { host, input, timing, event } = mountFields("mysql", "BEFORE", "INSERT");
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
  ])("serializes multi-event selections for %s", async (dialect, initialTiming, initialEvent, expected) => {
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

  it("preserves column-qualified events and shows read-only metadata without changing it", () => {
    const { input, host, timing, event } = mountFields("oracle", "COMPOUND", 'UPDATE OF "Status"', true);
    expect(input("UPDATE")).toBeUndefined();
    expect([...host.querySelectorAll("input")].map((field) => field.value)).toEqual(["COMPOUND", 'UPDATE OF "Status"']);
    expect([...host.querySelectorAll("fieldset")].every((field) => field.disabled)).toBe(true);
    expect([timing.value, event.value]).toEqual(["COMPOUND", 'UPDATE OF "Status"']);
  });
});
