import type { Component } from "vue";

export interface ContextMenuItem {
  /** Stable built-in action key used by the sidebar's saved menu preferences. */
  sidebarActionId?: string;
  /** Third-party trees must not be interpreted as built-in actions by their labels. */
  menuOrigin?: "plugin";
  label: string;
  action?: () => void;
  disabled?: boolean | (() => boolean);
  separator?: boolean;
  icon?: Component;
  iconClass?: string;
  title?: string;
  indentLevel?: number;
  checked?: boolean;
  closeOnSelect?: boolean;
  /** Refresh an open menu after a non-closing action, using the accepted target. */
  refreshItems?: () => ContextMenuItem[];
  checkedStyle?: "check" | "switch";
  // Raw shortcut syntax such as `Mod+C` or `Shift+Alt+U`; display formatting stays in this component.
  shortcut?: string;
  variant?: "default" | "destructive";
  visible?: boolean;
  children?: ContextMenuItem[];
  /** An explicitly actionable parent executes its fixed first child on click. */
  executeFirstChild?: boolean;
}

export type ContextMenuClose = () => void;

/** Marker attribute on scrollable context menu / submenu roots. */
export const CONTEXT_MENU_SCROLL_ROOT_ATTR = "data-dbx-context-menu";

export function isContextMenuInternalScroll(event: Event): boolean {
  const target = event.target;
  return target instanceof Element && target.closest(`[${CONTEXT_MENU_SCROLL_ROOT_ATTR}]`) !== null;
}

export interface ContextMenuRegistration {
  activate(triggerTarget?: Node | null): void;
  setOpen(open: boolean, triggerTarget?: Node | null): void;
  dispose(): void;
}

export interface ContextMenuRegistry {
  register(close: ContextMenuClose): ContextMenuRegistration;
}

export function createContextMenuRegistry(documentTarget: EventTarget, windowTarget: EventTarget): ContextMenuRegistry {
  const openMenus = new Map<ContextMenuClose, Node | null>();
  let hostCount = 0;
  let listenersAttached = false;

  function closeAll() {
    const closers = [...openMenus.keys()];
    openMenus.clear();
    for (const close of closers) close();
  }

  function shouldCloseOnScroll(event: Event, triggerTarget: Node | null): boolean {
    if (isContextMenuInternalScroll(event)) return false;
    if (!triggerTarget || !triggerTarget.isConnected) return true;
    const target = event.target;
    if (!(target instanceof Node)) return true;
    if (target === documentTarget || target === windowTarget) return true;
    if (typeof document !== "undefined" && (target === document || target === document.documentElement || target === document.body)) {
      return true;
    }
    return target.contains(triggerTarget);
  }

  function closeAllOnScroll(event: Event) {
    if (isContextMenuInternalScroll(event)) return;
    const entries = [...openMenus.entries()];
    for (const [close, triggerTarget] of entries) {
      if (shouldCloseOnScroll(event, triggerTarget)) {
        openMenus.delete(close);
        close();
      }
    }
  }

  function attachListeners() {
    if (listenersAttached) return;
    documentTarget.addEventListener("contextmenu", closeAll, true);
    documentTarget.addEventListener("scroll", closeAllOnScroll, true);
    windowTarget.addEventListener("resize", closeAll);
    listenersAttached = true;
  }

  function detachListeners() {
    if (!listenersAttached) return;
    documentTarget.removeEventListener("contextmenu", closeAll, true);
    documentTarget.removeEventListener("scroll", closeAllOnScroll, true);
    windowTarget.removeEventListener("resize", closeAll);
    listenersAttached = false;
    openMenus.clear();
  }

  return {
    register(close) {
      hostCount += 1;
      attachListeners();
      let disposed = false;

      return {
        activate(triggerTarget) {
          if (disposed) return;
          const closers = [...openMenus.keys()];
          openMenus.clear();
          for (const activeClose of closers) {
            if (activeClose !== close) activeClose();
          }
          openMenus.set(close, triggerTarget ?? null);
        },
        setOpen(open, triggerTarget) {
          if (disposed) return;
          if (open) {
            openMenus.set(close, triggerTarget ?? openMenus.get(close) ?? null);
          } else {
            openMenus.delete(close);
          }
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          openMenus.delete(close);
          hostCount -= 1;
          if (hostCount === 0) detachListeners();
        },
      };
    },
  };
}

let globalContextMenuRegistry: ContextMenuRegistry | undefined;

export function registerGlobalContextMenu(close: ContextMenuClose): ContextMenuRegistration {
  globalContextMenuRegistry ??= createContextMenuRegistry(document, window);
  return globalContextMenuRegistry.register(close);
}
