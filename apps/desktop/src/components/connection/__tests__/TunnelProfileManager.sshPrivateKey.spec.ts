// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { TunnelProfile } from "@/types/database";

const { tunnelStore, backend, toastFn } = vi.hoisted(() => ({
  tunnelStore: {
    profiles: [] as TunnelProfile[],
    isLoaded: true,
    init: vi.fn(),
    refresh: vi.fn(),
    saveProfiles: vi.fn(),
    testProfile: vi.fn(),
  },
  backend: {
    listSshConfigHosts: vi.fn(),
    listSshAgentIdentities: vi.fn(),
  },
  toastFn: vi.fn(),
}));

const reactiveTunnelStore = reactive(tunnelStore);

vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => reactiveTunnelStore }));
vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastFn }) }));
vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      setup:
        (_props, { attrs, slots }) =>
        () =>
          h("button", attrs, slots.default?.()),
    }),
  };
});
vi.mock("@/components/ui/input", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Input: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", { ...attrs, value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/PasswordInput.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup:
        (props, { attrs, emit }) =>
        () =>
          h("input", { ...attrs, type: "password", value: props.modelValue, onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value) }),
    }),
  };
});
vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });
  const Select = defineComponent({
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup:
      (props, { slots, emit }) =>
      () =>
        h("div", { "data-select-value": props.modelValue, onChange: (event: Event) => emit("update:modelValue", (event.target as HTMLSelectElement).value) }, slots.default?.()),
  });
  return { Select, SelectContent: pass, SelectItem: pass, SelectTrigger: pass, SelectValue: pass };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { defineComponent, h } = await import("vue");
  const pass = defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        h("span", slots.default?.()),
  });
  return { Tooltip: pass, TooltipContent: pass, TooltipTrigger: pass };
});

import TunnelProfileManager from "@/components/connection/TunnelProfileManager.vue";

const mountedApps: App[] = [];

async function settle() {
  for (let i = 0; i < 6; i++) await nextTick();
}

async function mountManager(initialProfiles: TunnelProfile[]) {
  reactiveTunnelStore.profiles = initialProfiles;
  reactiveTunnelStore.isLoaded = true;
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(defineComponent({ setup: () => () => h(TunnelProfileManager) }));
  app.use(i18n);
  mountedApps.push(app);
  app.mount(container);
  await settle();
  return container;
}

beforeEach(() => {
  tunnelStore.init.mockReset();
  tunnelStore.saveProfiles.mockReset().mockImplementation(async (next: TunnelProfile[]) => {
    reactiveTunnelStore.profiles = next;
  });
  backend.listSshConfigHosts.mockResolvedValue([]);
  backend.listSshAgentIdentities.mockResolvedValue([]);
  toastFn.mockReset();
});

afterEach(() => {
  while (mountedApps.length) mountedApps.pop()!.unmount();
  document.body.innerHTML = "";
});

describe("TunnelProfileManager inline SSH private key", () => {
  it("switches an SSH tunnel profile to Paste Key mode, strips invisible characters, and saves", async () => {
    const profile: TunnelProfile = {
      type: "ssh",
      id: "prof-1",
      name: "Prod Bastion",
      enabled: true,
      host: "bastion.example.com",
      port: 22,
      user: "deploy",
      password: "",
      key_path: "~/.ssh/id_rsa",
      private_key: "",
      key_passphrase: "",
      connect_timeout_secs: 5,
      expose_lan: false,
      auth_method: "key",
    };

    const container = await mountManager([profile]);
    const inlineBtn = container.querySelector<HTMLButtonElement>('[data-ssh-key-source="inline"]')!;
    inlineBtn.click();
    await settle();

    const textarea = container.querySelector<HTMLTextAreaElement>("[data-password-textarea]")!;
    textarea.value = "\uFEFF-----BEGIN RSA PRIVATE KEY-----\nTEST\u200BKEY\n-----END RSA PRIVATE KEY-----";
    textarea.dispatchEvent(new Event("input"));
    await settle();

    const saveLabel = i18n.global.t("settings.tunnelsSave");
    const saveBtn = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.trim() === saveLabel)!;
    saveBtn.click();
    await settle();

    expect(tunnelStore.saveProfiles).toHaveBeenCalledTimes(1);
    const saved = tunnelStore.saveProfiles.mock.calls[0][0] as TunnelProfile[];
    expect(saved[0]).toMatchObject({
      type: "ssh",
      id: "prof-1",
      key_path: "",
      private_key: "-----BEGIN RSA PRIVATE KEY-----\nTESTKEY\n-----END RSA PRIVATE KEY-----",
    });
  });

  it("loads a saved redacted inline key in inline mode and clears it explicitly via Clear key button", async () => {
    const savedRef = "__DBX_SAVED_CREDENTIAL__:tunnel-ref";
    const profile: TunnelProfile = {
      type: "ssh",
      id: "prof-redacted",
      name: "Shared Bastion",
      enabled: true,
      host: "bastion.example.com",
      port: 22,
      user: "deploy",
      password: "",
      key_path: "",
      private_key: savedRef,
      key_passphrase: "",
      connect_timeout_secs: 5,
      expose_lan: false,
      auth_method: "key",
    };

    const container = await mountManager([profile]);
    const inlineBtn = container.querySelector<HTMLButtonElement>('[data-ssh-key-source="inline"]')!;
    expect(inlineBtn.getAttribute("aria-pressed")).toBe("true");

    const textarea = container.querySelector<HTMLTextAreaElement>("[data-password-textarea]")!;
    expect(textarea.value).toBe("");
    expect(textarea.placeholder).toBe(i18n.global.t("connection.sshPrivateKeySavedPlaceholder"));

    const clearBtn = container.querySelector<HTMLButtonElement>("[data-ssh-private-key-clear]")!;
    expect(clearBtn).not.toBeNull();
    clearBtn.click();
    await settle();

    expect(inlineBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-ssh-private-key-clear]")).toBeNull();

    const saveLabel = i18n.global.t("settings.tunnelsSave");
    const saveBtn = Array.from(container.querySelectorAll("button")).find((el) => el.textContent?.trim() === saveLabel)!;
    saveBtn.click();
    await settle();

    const saved = tunnelStore.saveProfiles.mock.calls[0][0] as TunnelProfile[];
    expect(saved[0]).toMatchObject({ type: "ssh", id: "prof-redacted", private_key: "", key_path: "" });
  });
});
