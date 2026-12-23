// @vitest-environment happy-dom
import { createApp, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const passthrough = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  return { Dialog: passthrough, DialogContent: passthrough, DialogFooter: passthrough, DialogHeader: passthrough, DialogTitle: passthrough };
});

import SqlServerCreateDialog from "../SqlServerCreateDialog.vue";

const pages = [
  { id: "general", label: "General" },
  { id: "roles", label: "Roles" },
];

let app: App | undefined;
let root: HTMLElement;

function mountDialog(props: Record<string, unknown> = {}) {
  const events = { submit: vi.fn(), script: vi.fn(), close: vi.fn() };
  root = document.createElement("div");
  document.body.append(root);
  app = createApp({
    render: () => h(SqlServerCreateDialog, { open: true, title: "New login", pages, canSubmit: true, onSubmit: events.submit, onScript: events.script, "onUpdate:open": events.close, ...props }, { general: () => h("input", { id: "name" }), roles: () => h("input", { id: "role" }) }),
  });
  app.mount(root);
  return events;
}

const element = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
const pressEnter = () => element("form").dispatchEvent(new Event("submit", { cancelable: true }));

describe("SqlServerCreateDialog", () => {
  afterEach(() => {
    app?.unmount();
    root.remove();
  });

  it("keeps typed values when switching pages", async () => {
    mountDialog();
    const name = element<HTMLInputElement>("#name");
    name.value = "abc";
    element('[data-page="roles"]').click();
    await nextTick();
    expect(element<HTMLElement>("#name").closest("section")!.style.display).toBe("none");
    element('[data-page="general"]').click();
    await nextTick();
    expect(element("#name")).toBe(name);
    expect(name.value).toBe("abc");
  });

  it("emits script and submit", () => {
    const events = mountDialog();
    element('[data-action="script"]').click();
    element('[data-action="submit"]').click();
    expect(events.script).toHaveBeenCalledOnce();
    expect(events.submit).toHaveBeenCalledOnce();
  });

  it("does not submit an incomplete form, even with Enter", () => {
    const events = mountDialog({ canSubmit: false });
    pressEnter();
    expect(events.submit).not.toHaveBeenCalled();
  });

  it("cannot be submitted twice or closed while submitting", () => {
    const events = mountDialog({ submitting: true });
    pressEnter();
    element('[data-action="cancel"]').click();
    expect(events.submit).not.toHaveBeenCalled();
    expect(events.close).not.toHaveBeenCalled();
  });

  it("says what is missing instead of the note about passwords", () => {
    mountDialog({ canSubmit: false, hint: "Enter a name", hasSecrets: true });
    expect(element("[data-hint]").textContent).toBe("Enter a name");
    expect(root.textContent).not.toContain("sqlServerCreate.secretsOmitted");
  });

  it("opens the script but never submits when it only shows properties", () => {
    const events = mountDialog({ readOnly: true });
    expect(element('[data-action="submit"]')).toBeNull();
    pressEnter();
    expect(events.submit).not.toHaveBeenCalled();
    element('[data-action="script"]').click();
    expect(events.script).toHaveBeenCalledOnce();
  });

  it("shows the server error", () => {
    mountDialog({ error: "boom" });
    expect(element('[role="alert"]').textContent).toBe("boom");
  });
});
