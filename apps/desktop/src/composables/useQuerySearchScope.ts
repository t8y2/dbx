import { computed, inject, shallowReactive, watchEffect, type InjectionKey, type Ref } from "vue";

type SearchDestination = "sql" | "results";
type OpenSearch = (text: string) => boolean;

export function createQuerySearchScope(canSwitchTab: (tabId: string) => boolean) {
  return {
    canSwitchTab,
    sql: shallowReactive(new Map<string, OpenSearch>()),
    results: shallowReactive(new Map<string, OpenSearch>()),
  };
}

export const QUERY_SEARCH_SCOPE: InjectionKey<ReturnType<typeof createQuerySearchScope>> = Symbol("query-search-scope");

export const QUERY_SEARCH_EDITOR_ACTIVE: InjectionKey<Readonly<Ref<boolean>>> = Symbol("query-search-editor-active");

export function useQuerySearchScope(destination: SearchDestination, tabId: () => string | undefined, openSearch: OpenSearch) {
  const workspace = inject(QUERY_SEARCH_SCOPE, undefined);
  const peer = computed(() => {
    const id = tabId();
    if (!workspace || !id || !workspace.canSwitchTab(id)) return undefined;
    return workspace[destination === "sql" ? "results" : "sql"].get(id);
  });

  if (workspace) {
    const surfaces = workspace[destination];
    const editorActive = destination === "sql" ? inject(QUERY_SEARCH_EDITOR_ACTIVE, undefined) : undefined;
    watchEffect((onCleanup) => {
      const id = tabId();
      if (!id || editorActive?.value === false) return;
      surfaces.set(id, openSearch);
      onCleanup(() => {
        if (surfaces.get(id) === openSearch) surfaces.delete(id);
      });
    });
  }

  return peer;
}
