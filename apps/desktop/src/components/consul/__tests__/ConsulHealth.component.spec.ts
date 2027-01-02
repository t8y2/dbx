// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import ConsulHealth from "../ConsulHealth.vue";

const check = (CheckID: string, Type: string) => ({ CheckID, Name: CheckID, Type, Node: "node", Status: "critical", ServiceTags: [], Definition: {} });

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => undefined }) }));
vi.mock("@/lib/backend/api", () => ({
  consulHealthState: () => Promise.resolve({ items: [] }),
  consulAgentSelf: () => Promise.resolve({ node: "node" }),
  consulAgentChecks: () => Promise.resolve({ beat: check("beat", "ttl"), web: check("web", "http") }),
  consulCancelBlocking: () => Promise.resolve(true),
}));

it("offers to report the state of a TTL check, which an agent names only by its type", async () => {
  const host = document.createElement("div");
  const app = createApp(ConsulHealth, { connectionId: "c" });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  app.mount(host);
  onTestFinished(() => app.unmount());

  await vi.waitFor(() => expect(host.textContent).toContain("beat"));
  expect(host.textContent).toContain("web");
  for (const title of ["ttlPass", "ttlWarn", "ttlFail"]) expect(host.querySelectorAll(`[title="consul.ui.${title}"]`)).toHaveLength(1);
});
