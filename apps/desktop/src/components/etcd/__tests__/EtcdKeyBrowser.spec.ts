// @vitest-environment happy-dom

import { expect, it, vi } from "vitest";
import { createApp } from "vue";
import EtcdKeyBrowser from "@/components/etcd/EtcdKeyBrowser.vue";

const ensureEtcdAccessCapabilities = vi.hoisted(() => vi.fn());
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/kv/KvKeyBrowser.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/etcd/EtcdAdminConsole.vue", () => ({ default: { render: () => null } }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    connections: [],
    getConfig: () => ({ id: "etcd-1", db_type: "etcd" }),
    getEtcdAccessCapabilities: () => ({ admin: false, writable: false }),
    ensureEtcdAccessCapabilities,
  }),
}));

it("checks access passively on restored tabs and on subsequent TTL refreshes", async () => {
  vi.useFakeTimers();
  const app = createApp(EtcdKeyBrowser, { connectionId: "etcd-1" });
  try {
    app.mount(document.createElement("div"));
    const options = { force: true, verifyHealth: false, passive: true };
    expect(ensureEtcdAccessCapabilities).toHaveBeenNthCalledWith(1, "etcd-1", options);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ensureEtcdAccessCapabilities).toHaveBeenNthCalledWith(2, "etcd-1", options);
  } finally {
    app.unmount();
    vi.useRealTimers();
  }
});
