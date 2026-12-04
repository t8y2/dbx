// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    // Keep the interpolated named params visible so the assertions can prove
    // the component forwards its counts instead of hard-coding them.
    t: (key: string, named?: Record<string, unknown>) => (named ? `${key}(${Object.values(named).join(",")})` : key),
  }),
}));

vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs }) {
      return () => h("span", attrs);
    },
  });
  return Object.fromEntries(["Braces", "Copy"].map((name) => [name, Icon]));
});

import DiagramBottomBar from "../DiagramBottomBar.vue";

const mountedApps: App[] = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

const BASE_PROPS = {
  tablesCount: 2,
  relationshipsCount: 0,
  matchRelationshipCount: 0,
  customRelationshipCount: 0,
  generatedJoinSql: "",
};

function mountBottomBar(props: Partial<typeof BASE_PROPS> = {}) {
  const copyCalls: Array<() => void> = [];
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(DiagramBottomBar, {
    ...BASE_PROPS,
    ...props,
    "onCopy-join-sql": (onCopied: () => void) => copyCalls.push(onCopied),
  });
  // The tooltip directive has its own dedicated spec; a no-op keeps this test
  // on the bar's own behaviour.
  app.directive("app-tooltip", {});
  app.mount(host);
  mountedApps.push(app);
  return { host, copyCalls };
}

function buttonContaining(text: string) {
  return [...document.querySelectorAll("button")].find((button) => button.textContent?.includes(text));
}

describe("DiagramBottomBar", () => {
  it("always shows the table and relationship counts", async () => {
    const { host } = mountBottomBar({ tablesCount: 4, relationshipsCount: 7 });
    await nextTick();

    const badges = host.textContent ?? "";
    expect(badges).toContain("diagram.tablesCount(4)");
    expect(badges).toContain("diagram.relationshipsCount(7)");
  });

  it("only shows the match and custom counts when they are non-zero", async () => {
    const { host } = mountBottomBar({ matchRelationshipCount: 0, customRelationshipCount: 0 });
    await nextTick();
    expect(host.textContent).not.toContain("diagram.matchRelationshipsCount");
    expect(host.textContent).not.toContain("diagram.customRelationshipsCount");

    const { host: countedHost } = mountBottomBar({ matchRelationshipCount: 2, customRelationshipCount: 5 });
    await nextTick();
    expect(countedHost.textContent).toContain("diagram.matchRelationshipsCount(2)");
    expect(countedHost.textContent).toContain("diagram.customRelationshipsCount(5)");
  });

  it("hides the join-SQL popover entry when there is no SQL", async () => {
    mountBottomBar({ generatedJoinSql: "" });
    await nextTick();
    expect(buttonContaining("diagram.relationalSqlQuery")).toBeUndefined();

    mountBottomBar({ generatedJoinSql: "   \n  " });
    await nextTick();
    expect(buttonContaining("diagram.relationalSqlQuery")).toBeUndefined();
  });

  it("emits a copy callback that closes the join-SQL popover", async () => {
    const { host, copyCalls } = mountBottomBar({ generatedJoinSql: "SELECT 1" });
    await nextTick();

    const trigger = buttonContaining("diagram.relationalSqlQuery")!;
    expect(trigger).toBeTruthy();
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    // The popover content mounts; it stays in the DOM while its exit animation
    // runs, so the open/closed state is read off the trigger instead.
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(buttonContaining("diagram.copyJoinSql")).toBeTruthy();
    expect(host.querySelector("pre")).toBeNull();
    expect(document.querySelector("pre")?.textContent).toBe("SELECT 1");

    buttonContaining("diagram.copyJoinSql")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();

    expect(copyCalls).toHaveLength(1);

    copyCalls[0]!();
    await nextTick();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
});
