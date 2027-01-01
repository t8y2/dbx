import { describe, expect, it } from "vitest";
import { createTunnelProfile } from "@/lib/connection/tunnelProfiles";
import {
  addTunnelProfileGroup,
  areTunnelProfileGroupStatesEqual,
  assignTunnelProfileGroup,
  deleteTunnelProfileGroup,
  groupTunnelProfiles,
  loadTunnelProfileGroupState,
  pruneTunnelProfileGroupAssignments,
  renameTunnelProfileGroup,
  reorderTunnelProfiles,
  saveTunnelProfileGroupState,
  TUNNEL_PROFILE_GROUPS_STORAGE_KEY,
} from "@/lib/connection/tunnelProfileGroups";
import type { TunnelProfile } from "@/types/database";

function makeProfile(id: string, name: string): TunnelProfile {
  return { ...createTunnelProfile("ssh"), id, name } as TunnelProfile;
}

describe("tunnelProfileGroups", () => {
  it("groups profiles by assignment and keeps ungrouped entries in the default section", () => {
    const a = makeProfile("p1", "Bastion A");
    const b = makeProfile("p2", "Bastion B");
    const c = makeProfile("p3", "Proxy C");

    let state = addTunnelProfileGroup({ groups: [], assignments: {} }, "Production");
    state = addTunnelProfileGroup(state, "Staging");
    state = assignTunnelProfileGroup(state, "p1", "Production");
    state = assignTunnelProfileGroup(state, "p3", "Staging");

    const sections = groupTunnelProfiles([a, b, c], state);
    expect(sections.map((s) => ({ name: s.name, ids: s.profiles.map((p) => p.id) }))).toEqual([
      { name: "Production", ids: ["p1"] },
      { name: "Staging", ids: ["p3"] },
      { name: "", ids: ["p2"] },
    ]);
  });

  it("renames and deletes groups cleanly without losing profiles", () => {
    let state = assignTunnelProfileGroup({ groups: [], assignments: {} }, "p1", "Prod");
    state = assignTunnelProfileGroup(state, "p2", "Prod");
    state = renameTunnelProfileGroup(state, "Prod", "Production");
    expect(state.groups).toEqual(["Production"]);
    expect(state.assignments).toEqual({ p1: "Production", p2: "Production" });

    state = deleteTunnelProfileGroup(state, "Production");
    expect(state.groups).toEqual([]);
    expect(state.assignments).toEqual({});
  });

  it("reorders profiles before and after targets", () => {
    const profiles = [makeProfile("p1", "A"), makeProfile("p2", "B"), makeProfile("p3", "C")];
    expect(reorderTunnelProfiles(profiles, "p3", "p1", "before").map((p) => p.id)).toEqual(["p3", "p1", "p2"]);
    expect(reorderTunnelProfiles(profiles, "p1", "p3", "after").map((p) => p.id)).toEqual(["p2", "p3", "p1"]);
    expect(reorderTunnelProfiles(profiles, "p2", "p2", "before").map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("persists and prunes stale profile assignments", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    const saved = assignTunnelProfileGroup(addTunnelProfileGroup({ groups: [], assignments: {} }, "EmptyGroup"), "p1", "Prod");
    saveTunnelProfileGroupState(saved, storage);
    expect(store.has(TUNNEL_PROFILE_GROUPS_STORAGE_KEY)).toBe(true);

    const loaded = loadTunnelProfileGroupState(storage);
    expect(loaded).toEqual({ groups: ["EmptyGroup", "Prod"], assignments: { p1: "Prod" } });

    const pruned = pruneTunnelProfileGroupAssignments(loaded, [makeProfile("p2", "Other")]);
    expect(pruned).toEqual({ groups: ["EmptyGroup", "Prod"], assignments: {} });
  });

  it("compares group states regardless of assignment key order", () => {
    const first = { groups: ["Prod", "Staging"], assignments: { p1: "Prod", p2: "Staging" } };
    const reorderedKeys = { groups: ["Prod", "Staging"], assignments: { p2: "Staging", p1: "Prod" } };
    const changedGroup = { groups: ["Prod", "Staging"], assignments: { p1: "Staging", p2: "Staging" } };
    expect(areTunnelProfileGroupStatesEqual(first, reorderedKeys)).toBe(true);
    expect(areTunnelProfileGroupStatesEqual(first, changedGroup)).toBe(false);
  });
});
