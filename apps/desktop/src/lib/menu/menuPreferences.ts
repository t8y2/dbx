export type MenuPlacement = "top" | "group" | "hidden";
export type MenuActionCatalog<Id extends string> = Readonly<Record<Id, readonly [labelKey: string, defaultPlacement: MenuPlacement]>>;

export interface MenuPreferences<Id extends string> {
  placements: Partial<Record<Id, MenuPlacement>>;
  order: Id[];
}

export const MENU_PLACEMENTS: readonly MenuPlacement[] = ["top", "group", "hidden"];

export function createMenuPreferenceModel<Id extends string>(catalog: MenuActionCatalog<Id>, fixedIds: readonly Id[] = []) {
  const ids = Object.keys(catalog) as Id[];
  const knownIds = new Set<string>(ids);
  const fixed = new Set(fixedIds);

  function placement(id: Id, preferences: MenuPreferences<Id>): MenuPlacement {
    return preferences.placements[id] ?? catalog[id][1];
  }

  function topOrder(preferences: MenuPreferences<Id>): Id[] {
    return [...new Set([...preferences.order, ...ids])].filter((id) => placement(id, preferences) === "top");
  }

  function normalize(value: unknown): MenuPreferences<Id> {
    const input = value && typeof value === "object" ? (value as { placements?: Record<string, unknown>; order?: unknown }) : {};
    const placements: MenuPreferences<Id>["placements"] = {};
    for (const id of ids) {
      const candidate = input.placements?.[id];
      if (fixed.has(id) || candidate === catalog[id][1]) continue;
      if (candidate === "top" || candidate === "group" || candidate === "hidden") placements[id] = candidate;
    }
    const values = Array.isArray(input.order) ? input.order : [];
    const order = [...new Set(values.filter((id): id is Id => typeof id === "string" && knownIds.has(id)))];
    return { placements, order };
  }

  return { catalog, ids, isFixed: (id: Id) => fixed.has(id), placement, topOrder, normalize };
}
