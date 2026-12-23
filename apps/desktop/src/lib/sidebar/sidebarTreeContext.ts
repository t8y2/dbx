import type { InjectionKey } from "vue";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import type { FlatTreeNode } from "@/composables/useFlatTree";
import type { OracleDatabaseLinkScope } from "@/lib/database/oracleDatabaseLinks";
import type { SidebarNodeHighlightMatcher } from "@/lib/sidebar/sidebarSearchHighlight";
import type { TreeNode } from "@/types/database";

export interface SidebarTreeContext {
  presentMenu?: (items: ContextMenuItem[], type: TreeNode["type"]) => ContextMenuItem[];
  getVisibleNodes: () => TreeNode[];
  getVisibleNodeIndex: (id: string) => number;
  openOracleDatabaseLinks?: (node: TreeNode, intent?: "list" | "create", createScopes?: OracleDatabaseLinkScope[]) => void;
  getProjectedConnectionIds?: () => ReadonlySet<string> | null;
  isSearchProjectionActive?: () => boolean;
  getSearchHighlight?: (node: TreeNode) => SidebarNodeHighlightMatcher | null;
  retainSearchDetailTable?: (node: TreeNode) => void;
  findSearchDetailNode?: (node: TreeNode) => TreeNode | null;
  removeVerifiedTriggerNode?: (node: TreeNode) => void;
  getTreeLoadSearchOptions?: (node: TreeNode) => { searchFilter: string; allowGlobalSearchMismatch: true; expectedSidebarSearchQuery: string } | undefined;
  setTableSearchQuery?: (parentNodeId: string, query: string, local: boolean) => void;
  getIndexSearchQuery?: (parentNodeId: string) => string;
  setIndexSearchQuery?: (parentNodeId: string, query: string) => void;
  refreshTableSearchIndex?: (parentNodeId: string) => void;
  registerPasteHandler?: (nodeId: string, callback: () => void) => () => void;
  /** Selectable visible rows (pseudo rows like table search controls are already
   * filtered out) driving keyboard arrow navigation. */
  getVisibleFlatNodes?: () => readonly FlatTreeNode[];
  /** Moves DOM focus to a rendered row after keyboard navigation changed the selection. */
  focusTreeNode?: (nodeId: string) => void;
}

export const sidebarTreeContextKey: InjectionKey<SidebarTreeContext> = Symbol("sidebar-tree-context");
