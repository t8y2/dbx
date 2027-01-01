import type { TunnelProfile } from "@/types/database";

export const TUNNEL_PROFILE_GROUPS_STORAGE_KEY = "dbx-tunnel-profile-groups-v1";

export interface TunnelProfileGroupState {
  /** Custom user-created group names (preserves empty groups and display order). */
  groups: string[];
  /** Mapping of `profile.id` -> group name. Absent or empty means ungrouped. */
  assignments: Record<string, string>;
}

export interface TunnelProfileGroupSection {
  /** Empty string represents the default ungrouped section. */
  name: string;
  profiles: TunnelProfile[];
}

export function normalizeTunnelProfileGroupName(value: string | undefined | null): string {
  return (value ?? "").trim();
}

export function normalizeTunnelProfileGroupState(raw: unknown): TunnelProfileGroupState {
  if (!raw || typeof raw !== "object") {
    return { groups: [], assignments: {} };
  }
  const source = raw as Partial<TunnelProfileGroupState>;
  const groups: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(source.groups)) {
    for (const item of source.groups) {
      if (typeof item !== "string") continue;
      const name = normalizeTunnelProfileGroupName(item);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      groups.push(name);
    }
  }
  const assignments: Record<string, string> = {};
  if (source.assignments && typeof source.assignments === "object") {
    for (const [id, group] of Object.entries(source.assignments)) {
      if (typeof group !== "string") continue;
      const name = normalizeTunnelProfileGroupName(group);
      if (!id || !name) continue;
      assignments[id] = name;
      if (!seen.has(name)) {
        seen.add(name);
        groups.push(name);
      }
    }
  }
  return { groups, assignments };
}

export function areTunnelProfileGroupStatesEqual(a: TunnelProfileGroupState, b: TunnelProfileGroupState): boolean {
  const assignments = Object.entries(a.assignments);
  return a.groups.length === b.groups.length && a.groups.every((name, index) => name === b.groups[index]) && assignments.length === Object.keys(b.assignments).length && assignments.every(([id, name]) => b.assignments[id] === name);
}

export function loadTunnelProfileGroupState(storage: Pick<Storage, "getItem"> | undefined = typeof localStorage !== "undefined" ? localStorage : undefined): TunnelProfileGroupState {
  if (!storage) return { groups: [], assignments: {} };
  try {
    const raw = storage.getItem(TUNNEL_PROFILE_GROUPS_STORAGE_KEY);
    if (!raw) return { groups: [], assignments: {} };
    return normalizeTunnelProfileGroupState(JSON.parse(raw));
  } catch {
    return { groups: [], assignments: {} };
  }
}

export function saveTunnelProfileGroupState(state: TunnelProfileGroupState, storage: Pick<Storage, "setItem"> = localStorage): void {
  storage.setItem(TUNNEL_PROFILE_GROUPS_STORAGE_KEY, JSON.stringify(normalizeTunnelProfileGroupState(state)));
}

export function pruneTunnelProfileGroupAssignments(state: TunnelProfileGroupState, profiles: readonly Pick<TunnelProfile, "id">[]): TunnelProfileGroupState {
  const validIds = new Set(profiles.map((p) => p.id));
  const assignments: Record<string, string> = {};
  for (const [id, group] of Object.entries(state.assignments)) {
    if (validIds.has(id) && group) {
      assignments[id] = group;
    }
  }
  return normalizeTunnelProfileGroupState({ groups: state.groups, assignments });
}

export function addTunnelProfileGroup(state: TunnelProfileGroupState, rawName: string): TunnelProfileGroupState {
  const name = normalizeTunnelProfileGroupName(rawName);
  if (!name || state.groups.includes(name)) return state;
  return {
    groups: [...state.groups, name],
    assignments: { ...state.assignments },
  };
}

export function renameTunnelProfileGroup(state: TunnelProfileGroupState, oldName: string, rawNewName: string): TunnelProfileGroupState {
  const from = normalizeTunnelProfileGroupName(oldName);
  const to = normalizeTunnelProfileGroupName(rawNewName);
  if (!from || !to || from === to) return state;
  const groups = state.groups.map((g) => (g === from ? to : g)).filter((g, index, list) => list.indexOf(g) === index);
  const assignments: Record<string, string> = {};
  for (const [id, group] of Object.entries(state.assignments)) {
    assignments[id] = group === from ? to : group;
  }
  return { groups, assignments };
}

export function deleteTunnelProfileGroup(state: TunnelProfileGroupState, groupName: string): TunnelProfileGroupState {
  const target = normalizeTunnelProfileGroupName(groupName);
  if (!target) return state;
  const groups = state.groups.filter((g) => g !== target);
  const assignments: Record<string, string> = {};
  for (const [id, group] of Object.entries(state.assignments)) {
    if (group !== target) assignments[id] = group;
  }
  return { groups, assignments };
}

export function assignTunnelProfileGroup(state: TunnelProfileGroupState, profileId: string, rawGroupName: string): TunnelProfileGroupState {
  const name = normalizeTunnelProfileGroupName(rawGroupName);
  const assignments = { ...state.assignments };
  let groups = state.groups;
  if (!name) {
    delete assignments[profileId];
  } else {
    assignments[profileId] = name;
    if (!groups.includes(name)) {
      groups = [...groups, name];
    }
  }
  return { groups, assignments };
}

export function groupTunnelProfiles(profiles: readonly TunnelProfile[], state: TunnelProfileGroupState): TunnelProfileGroupSection[] {
  const buckets = new Map<string, TunnelProfile[]>();
  for (const name of state.groups) {
    buckets.set(name, []);
  }
  const ungrouped: TunnelProfile[] = [];
  for (const profile of profiles) {
    const group = normalizeTunnelProfileGroupName(state.assignments[profile.id]);
    if (group) {
      let list = buckets.get(group);
      if (!list) {
        list = [];
        buckets.set(group, list);
      }
      list.push(profile);
    } else {
      ungrouped.push(profile);
    }
  }
  const sections: TunnelProfileGroupSection[] = [];
  for (const [name, list] of buckets.entries()) {
    sections.push({ name, profiles: list });
  }
  if (ungrouped.length > 0 || sections.length === 0) {
    sections.push({ name: "", profiles: ungrouped });
  }
  return sections;
}

/**
 * Reorders `profiles` by moving `draggedId` before or after `targetId`.
 * Returns the original array reference if no move is needed.
 */
export function reorderTunnelProfiles(profiles: readonly TunnelProfile[], draggedId: string, targetId: string, position: "before" | "after" = "before"): TunnelProfile[] {
  if (!draggedId || !targetId || draggedId === targetId) return [...profiles];
  const fromIndex = profiles.findIndex((item) => item.id === draggedId);
  const toIndex = profiles.findIndex((item) => item.id === targetId);
  if (fromIndex < 0 || toIndex < 0) return [...profiles];
  const next = [...profiles];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return [...profiles];
  const adjustedTarget = next.findIndex((item) => item.id === targetId);
  const insertAt = position === "after" ? adjustedTarget + 1 : adjustedTarget;
  next.splice(insertAt, 0, moved);
  return next;
}
