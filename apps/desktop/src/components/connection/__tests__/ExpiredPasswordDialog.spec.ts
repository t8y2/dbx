// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import ExpiredPasswordDialog from "@/components/connection/ExpiredPasswordDialog.vue";
import { useExpiredPasswordPromptStore } from "@/stores/expiredPasswordPromptStore";

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

vi.mock("@/components/ui/dialog", () => {
  const Dialog = defineComponent({
    props: { open: Boolean },
    setup(props, { slots }) {
      return () => (props.open ? h("div", { class: "dialog-root" }, slots.default?.()) : null);
    },
  });
  const PassThrough = defineComponent({
    setup(_, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return {
    Dialog,
    DialogContent: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle: PassThrough,
    DialogDescription: PassThrough,
    DialogFooter: PassThrough,
  };
});

vi.mock("@/components/ui/PasswordInput.vue", () => ({
  default: defineComponent({
    props: { id: String, modelValue: String, disabled: Boolean, placeholder: String },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () =>
        h("input", {
          id: props.id,
          type: "password",
          value: props.modelValue,
          disabled: props.disabled,
          placeholder: props.placeholder,
          onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value),
        });
    },
  }),
}));

describe("ExpiredPasswordDialog", () => {
  let app: App<Element> | null = null;
  let host: HTMLDivElement | null = null;
  let pinia = createPinia();

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp(ExpiredPasswordDialog);
    app.use(pinia);
    app.mount(host);
  });

  afterEach(() => {
    app?.unmount();
    app = null;
    host?.remove();
    host = null;
  });

  function setInputValue(selector: string, value: string) {
    const input = host!.querySelector<HTMLInputElement>(selector)!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("validates empty and mismatched passwords, surfaces server policy error, and retries cleanly", async () => {
    const store = useExpiredPasswordPromptStore();
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error("ERROR 1819 (HY000): Your password does not satisfy the current policy requirements")).mockResolvedValueOnce(undefined);

    const promise = store.requestPasswordReset({
      connectionId: "mysql-1",
      connectionName: "Prod MySQL",
      username: "STD7056",
      defaultUpdateSavedPassword: true,
      onSubmit,
    });
    await nextTick();

    expect(host!.textContent).toContain("Prod MySQL");
    expect(host!.textContent).toContain("STD7056");

    const submitButton = () => host!.querySelectorAll("button")[1]!;

    // Empty password validation
    submitButton().click();
    await nextTick();
    expect(host!.querySelector('[role="alert"]')?.textContent?.trim()).toBe("connection.expiredPasswordRequired");
    expect(onSubmit).not.toHaveBeenCalled();

    // Mismatched confirmation validation
    setInputValue("#expired-new-password", "Weak1!");
    setInputValue("#expired-confirm-password", "Other1!");
    await nextTick();
    submitButton().click();
    await nextTick();
    expect(host!.querySelector('[role="alert"]')?.textContent?.trim()).toBe("connection.expiredPasswordMismatch");
    expect(onSubmit).not.toHaveBeenCalled();

    // Server policy rejection keeps dialog open with alert
    setInputValue("#expired-confirm-password", "Weak1!");
    await nextTick();
    submitButton().click();
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await nextTick();
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain("1819");
    expect(store.pending).toBeDefined();

    // Strong password succeeds and resolves prompt
    setInputValue("#expired-new-password", "StrongPass#2026!");
    setInputValue("#expired-confirm-password", "StrongPass#2026!");
    await nextTick();
    submitButton().click();

    await expect(promise).resolves.toEqual({
      newPassword: "StrongPass#2026!",
      updateSavedPassword: true,
    });
    expect(onSubmit).toHaveBeenNthCalledWith(2, "StrongPass#2026!");
    expect(store.pending).toBeUndefined();
  });

  it("resolves null when the user cancels", async () => {
    const store = useExpiredPasswordPromptStore();
    const promise = store.requestPasswordReset({
      connectionId: "mysql-1",
      connectionName: "Dev MySQL",
      defaultUpdateSavedPassword: false,
      onSubmit: vi.fn(),
    });
    await nextTick();

    const cancelButton = host!.querySelectorAll("button")[0]!;
    cancelButton.click();

    await expect(promise).resolves.toBeNull();
    expect(store.pending).toBeUndefined();
  });
});
