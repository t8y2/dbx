import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import type { TreeNode } from "@/types/database";

export interface SidebarContextMenuSession {
  /** Replace the sidebar's recorded menu target and items before opening. */
  setItems(items: ContextMenuItem[]): void;
  open(event: MouseEvent, items: ContextMenuItem[]): void;
  /** Merge resolved items into the menu that is already open for this request. */
  update(items: ContextMenuItem[]): void;
  isOpen(): boolean;
}

export interface SidebarContextMenuOpenDeps {
  build(node: TreeNode): ContextMenuItem[];
  resolve(node: TreeNode, staticItems: ContextMenuItem[]): Promise<ContextMenuItem[]> | ContextMenuItem[];
  present(items: ContextMenuItem[], node: TreeNode): ContextMenuItem[];
  document?: Pick<Document, "addEventListener" | "removeEventListener">;
}

export interface SidebarContextMenuOpener {
  open(event: MouseEvent, node: TreeNode, session: SidebarContextMenuSession): void;
  /** Invalidate pending requests and drop any listener still waiting to cancel one. */
  dispose(): void;
}

/**
 * Opens the sidebar context menu without ever waiting on plugin resolution.
 * Built-in items render synchronously; dynamic plugin items are merged into the
 * open menu once they arrive (and are dropped when the request went stale).
 */
export function createSidebarContextMenuOpener(deps: SidebarContextMenuOpenDeps): SidebarContextMenuOpener {
  let request = 0;
  let pendingCancelListener: (() => void) | null = null;

  function clearPendingCancelListener() {
    pendingCancelListener?.();
  }

  function open(event: MouseEvent, node: TreeNode, session: SidebarContextMenuSession) {
    const current = ++request;
    clearPendingCancelListener();
    const items = deps.build(node);
    const resolved = deps.resolve(node, items);
    const paint = (raw: ContextMenuItem[]) => {
      const presented = deps.present(raw, node);
      session.setItems(presented);
      return presented;
    };

    if (!(resolved instanceof Promise)) {
      session.open(event, paint(resolved));
      return;
    }

    if (items.length > 0) {
      // Static menu first: the first plugin invocation after startup can stall for
      // seconds while its backend activates, and holding the whole menu back made
      // connection right-clicks look dead (#17591).
      session.open(event, paint(items));
      void resolved
        .then((menuItems) => {
          // When no plugin contributes dynamic items the runtime resolves to the
          // original static array; re-rendering then would needlessly close a
          // submenu the user already expanded while waiting.
          if (current !== request || !session.isOpen() || menuItems === items) return;
          session.update(paint(menuItems));
        })
        .catch(() => {
          // A failing plugin cannot hold or clear the built-in menu already shown.
        });
      return;
    }

    // Nothing to show yet: wait for the plugin items, but a pointerdown elsewhere
    // must cancel the pending open instead of popping a menu later.
    const doc = deps.document ?? document;
    const cancelPending = () => {
      request += 1;
    };
    doc.addEventListener("pointerdown", cancelPending, { capture: true, once: true });
    const removeCancelListener = () => {
      doc.removeEventListener("pointerdown", cancelPending, true);
      if (pendingCancelListener === removeCancelListener) pendingCancelListener = null;
    };
    pendingCancelListener = removeCancelListener;
    void resolved
      .then((menuItems) => {
        if (current !== request) return;
        session.open(event, paint(menuItems));
      })
      .catch(() => {})
      .finally(removeCancelListener);
  }

  function dispose() {
    request += 1;
    clearPendingCancelListener();
  }

  return { open, dispose };
}
