// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import { saveTunnelProfiles } from "@/lib/backend/api";
import { createTunnelProfile } from "@/lib/connection/tunnelProfiles";
import { loadTunnelProfileGroupState, saveTunnelProfileGroupState, TUNNEL_PROFILE_GROUPS_STORAGE_KEY, type TunnelProfileGroupState } from "@/lib/connection/tunnelProfileGroups";
import { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import type { TunnelProfile } from "@/types/database";
import TunnelProfileManager from "../TunnelProfileManager.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  loadTunnelProfiles: vi.fn(async () => []),
  saveTunnelProfiles: vi.fn(async () => {}),
  listSshConfigHosts: vi.fn(async () => []),
  listSshAgentIdentities: vi.fn(async () => []),
  testTunnelProfile: vi.fn(async () => "ok"),
}));

function makeProfile(id: string, name: string): TunnelProfile {
  return { ...createTunnelProfile("ssh"), id, name } as TunnelProfile;
}

function createDragEvent(type: string, clientY = 0): DragEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY }) as DragEvent;
  Object.defineProperty(event, "dataTransfer", {
    value: { effectAllowed: "move", setData: vi.fn() },
  });
  return event;
}

async function mountManager(initialProfiles: TunnelProfile[], initialGroups?: TunnelProfileGroupState) {
  localStorage.removeItem(TUNNEL_PROFILE_GROUPS_STORAGE_KEY);
  if (initialGroups) {
    saveTunnelProfileGroupState(initialGroups);
  }
  const pinia = createPinia();
  const store = useTunnelProfileStore(pinia);
  store.profiles = initialProfiles;
  store.isLoaded = true;
  vi.mocked(saveTunnelProfiles).mockReset().mockResolvedValue(undefined);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp({ render: () => h(TooltipProvider, {}, () => h(TunnelProfileManager)) });
  app.use(pinia).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(container);
  onTestFinished(() => {
    app.unmount();
    container.remove();
    localStorage.removeItem(TUNNEL_PROFILE_GROUPS_STORAGE_KEY);
  });
  await nextTick();
  return { container, store };
}

function getProfileButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button[draggable="true"]'));
}

function getButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent?.trim() === text);
  if (!match) throw new Error(`Button "${text}" not found`);
  return match;
}

async function setInput(container: HTMLElement, placeholder: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}

async function addGroup(container: HTMLElement, name: string) {
  await setInput(container, en.settings.tunnelsGroupNamePlaceholder, name);
  getButtonByText(container, en.settings.tunnelsAddGroup).click();
  await nextTick();
}

function mockElementRect(el: HTMLElement, top: number, height: number) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 200,
    width: 200,
    x: 0,
    y: top,
    toJSON: () => ({}),
  });
}

describe("TunnelProfileManager", () => {
  it("reorders profiles after and before targets without parent group dragover overriding drop position", async () => {
    const profiles = [makeProfile("p1", "Alpha"), makeProfile("p2", "Beta"), makeProfile("p3", "Gamma")];
    const { container } = await mountManager(profiles, {
      groups: ["Production"],
      assignments: { p1: "Production", p2: "Production", p3: "Production" },
    });

    const initialButtons = getProfileButtons(container);
    expect(initialButtons.map((el) => el.textContent)).toEqual([expect.stringContaining("Alpha"), expect.stringContaining("Beta"), expect.stringContaining("Gamma")]);

    const [alphaBtn, betaBtn] = initialButtons;
    mockElementRect(betaBtn, 100, 40);

    // Drag Alpha onto the lower half of Beta -> should place Alpha AFTER Beta.
    alphaBtn.dispatchEvent(createDragEvent("dragstart"));
    betaBtn.dispatchEvent(createDragEvent("dragover", 132));
    await nextTick();
    expect(betaBtn.className).toContain("border-b-2");

    betaBtn.dispatchEvent(createDragEvent("drop", 132));
    await nextTick();

    const afterDownwardDrop = getProfileButtons(container);
    expect(afterDownwardDrop.map((el) => el.textContent)).toEqual([expect.stringContaining("Beta"), expect.stringContaining("Alpha"), expect.stringContaining("Gamma")]);

    // Drag Gamma onto the upper half of Beta -> should place Gamma BEFORE Beta.
    const [newBetaBtn, , gammaBtn] = afterDownwardDrop;
    mockElementRect(newBetaBtn, 100, 40);
    gammaBtn.dispatchEvent(createDragEvent("dragstart"));
    newBetaBtn.dispatchEvent(createDragEvent("dragover", 108));
    await nextTick();
    expect(newBetaBtn.className).toContain("border-t-2");

    newBetaBtn.dispatchEvent(createDragEvent("drop", 108));
    await nextTick();

    const afterUpwardDrop = getProfileButtons(container);
    expect(afterUpwardDrop.map((el) => el.textContent)).toEqual([expect.stringContaining("Gamma"), expect.stringContaining("Beta"), expect.stringContaining("Alpha")]);
  });

  it("moves a profile into another group when dropped on that group container", async () => {
    const profiles = [makeProfile("p1", "Alpha")];
    const { container } = await mountManager(profiles, {
      groups: ["Production", "Staging"],
      assignments: { p1: "Production" },
    });

    const saveBtn = getButtonByText(container, en.settings.tunnelsSave);
    expect(saveBtn.disabled).toBe(true);

    const [alphaBtn] = getProfileButtons(container);
    const stagingHeader = Array.from(container.querySelectorAll("span")).find((el) => el.textContent?.trim() === "Staging")!;
    const stagingContainer = stagingHeader.closest("div.rounded-md") as HTMLElement;

    alphaBtn.dispatchEvent(createDragEvent("dragstart"));
    stagingContainer.dispatchEvent(createDragEvent("dragover"));
    await nextTick();
    expect(stagingContainer.className).toContain("border-primary");

    stagingContainer.dispatchEvent(createDragEvent("drop"));
    await nextTick();

    // Group assignment change is tracked in draft and not yet persisted to localStorage.
    expect(saveBtn.disabled).toBe(false);
    expect(loadTunnelProfileGroupState().assignments).toEqual({ p1: "Production" });

    saveBtn.click();
    await nextTick();

    expect(loadTunnelProfileGroupState().assignments).toEqual({ p1: "Staging" });
    expect(saveBtn.disabled).toBe(true);
    expect(saveTunnelProfiles).not.toHaveBeenCalled();
  });

  it("keeps group edits and deleted profile assignments reversible via Reset until Save", async () => {
    const profiles = [makeProfile("p1", "Alpha"), makeProfile("p2", "Beta")];
    const { container } = await mountManager(profiles, {
      groups: ["Production"],
      assignments: { p1: "Production" },
    });

    const saveBtn = getButtonByText(container, en.settings.tunnelsSave);
    const resetBtn = getButtonByText(container, en.settings.tunnelsReset);
    expect(saveBtn.disabled).toBe(true);
    expect(resetBtn.disabled).toBe(true);

    // Create a new group in draft.
    await addGroup(container, "Staging");

    expect(saveBtn.disabled).toBe(false);
    expect(resetBtn.disabled).toBe(false);
    expect(loadTunnelProfileGroupState().groups).toEqual(["Production"]);

    // Delete the selected profile (Alpha, assigned to Production).
    getButtonByText(container, en.settings.tunnelsDelete).click();
    await nextTick();
    expect(getProfileButtons(container)).toHaveLength(1);
    expect(loadTunnelProfileGroupState().assignments).toEqual({ p1: "Production" });

    // Clicking Reset restores both the deleted profile, its group assignment, and removes the unsaved group.
    resetBtn.click();
    await nextTick();

    expect(getProfileButtons(container)).toHaveLength(2);
    expect(container.textContent).not.toContain("Staging");
    expect(saveBtn.disabled).toBe(true);
    expect(resetBtn.disabled).toBe(true);
    expect(loadTunnelProfileGroupState()).toEqual({ groups: ["Production"], assignments: { p1: "Production" } });
    expect(saveTunnelProfiles).not.toHaveBeenCalled();
  });

  it("saves the submitted changes and keeps edits made while the request is pending", async () => {
    const { container, store } = await mountManager([makeProfile("p1", "Alpha")]);
    const request = Promise.withResolvers<void>();
    vi.mocked(saveTunnelProfiles).mockReturnValueOnce(request.promise);

    await setInput(container, en.settings.tunnelsProfileNamePlaceholder, "Beta");
    await addGroup(container, "Production");
    const saveBtn = getButtonByText(container, en.settings.tunnelsSave);
    saveBtn.click();

    await setInput(container, en.settings.tunnelsProfileNamePlaceholder, "Gamma");
    await addGroup(container, "Staging");
    expect(loadTunnelProfileGroupState().groups).toEqual([]);
    request.resolve();

    await vi.waitFor(() => expect(saveBtn.disabled).toBe(false));
    expect(store.profiles[0].name).toBe("Beta");
    expect(getProfileButtons(container)[0].textContent).toContain("Gamma");
    expect(loadTunnelProfileGroupState().groups).toEqual(["Production"]);
    expect(container.textContent).toContain("Staging");

    saveBtn.click();
    await vi.waitFor(() => expect(saveBtn.disabled).toBe(true));
    expect(store.profiles[0].name).toBe("Gamma");
    expect(loadTunnelProfileGroupState().groups).toEqual(["Production", "Staging"]);
  });

  it("keeps a group edit available to retry when local storage cannot save it", async () => {
    const { container } = await mountManager([makeProfile("p1", "Alpha")]);
    const storage = localStorage;
    const setItem = vi.fn(storage.setItem.bind(storage)).mockImplementationOnce(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
    vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem, removeItem: storage.removeItem.bind(storage) });
    onTestFinished(() => vi.unstubAllGlobals());
    await addGroup(container, "Production");
    const saveBtn = getButtonByText(container, en.settings.tunnelsSave);

    saveBtn.click();
    await nextTick();
    expect(loadTunnelProfileGroupState().groups).toEqual([]);
    expect(saveBtn.disabled).toBe(false);

    saveBtn.click();
    await nextTick();
    expect(loadTunnelProfileGroupState().groups).toEqual(["Production"]);
    expect(saveBtn.disabled).toBe(true);
  });
});
