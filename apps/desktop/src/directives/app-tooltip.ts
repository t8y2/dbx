import type { Directive } from "vue";

export interface TooltipOptions {
  text: string;
  placement?: "top" | "bottom";
  delay?: number;
  offset?: number;
  class?: string;
  disabled?: boolean;
}

type Value = string | TooltipOptions | null | undefined;
type Instance = { options: TooltipOptions; controller: AbortController };
type Active = {
  target: HTMLElement;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  element?: HTMLDivElement;
  describedBy?: string | null;
};

const BASE = "fixed z-(--dbx-floating-layer-z-index) w-fit max-w-xs rounded-md bg-foreground px-3 py-1.5 text-xs text-background-solid shadow-md break-words pointer-events-none";
const ARROW = "absolute size-2.5 -translate-x-1/2 rotate-45 rounded-[2px] bg-foreground";

const instances = new WeakMap<HTMLElement, Instance>();
let active: Active | undefined; // only one tooltip at a time
let uid = 0;

function close(target?: HTMLElement) {
  if (!active || (target && active.target !== target)) return;
  clearTimeout(active.timer);
  active.controller.abort();
  if (active.element) {
    active.element.remove();
    if (active.describedBy == null) active.target.removeAttribute("aria-describedby");
    else active.target.setAttribute("aria-describedby", active.describedBy);
  }
  active = undefined;
}

function render(current: Active) {
  const options = instances.get(current.target)?.options;
  if (!options || options.disabled || !options.text.trim() || !current.target.isConnected) {
    close(current.target);
    return;
  }
  const { text, placement = "top", offset = 8 } = options;

  current.element?.remove();
  const el = document.createElement("div");
  el.id = `diagram-tooltip-${++uid}`;
  el.setAttribute("role", "tooltip");
  el.className = `${BASE} ${options.class ?? ""}`;
  el.style.left = el.style.top = "0";
  const arrow = document.createElement("span");
  arrow.setAttribute("aria-hidden", "true");
  el.append(text, arrow);
  document.body.append(el);

  const rect = current.target.getBoundingClientRect();
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  const fitsTop = rect.top >= height + offset + 8;
  const fitsBottom = innerHeight - rect.bottom >= height + offset + 8;
  const above = placement === "top" ? fitsTop || !fitsBottom : !fitsBottom && fitsTop;
  const center = rect.left + rect.width / 2;
  const left = Math.max(8, Math.min(center - width / 2, innerWidth - width - 8));

  el.style.left = `${left}px`;
  el.style.top = `${above ? rect.top - height - offset : rect.bottom + offset}px`;
  arrow.className = `${ARROW} ${above ? "-bottom-1.25" : "-top-1.25"}`;
  arrow.style.left = `${Math.max(10, Math.min(center - left, width - 10))}px`;

  current.element = el;
  const ids = [current.describedBy, el.id].filter(Boolean).join(" ");
  current.target.setAttribute("aria-describedby", ids);
  return el;
}

/** Legacy engines reject the `:focus-visible` selector; same guard as LightTooltip.hasFocusVisible. */
function matchesFocusVisible(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  try {
    return node.matches(":focus-visible");
  } catch {
    return false;
  }
}

function open(target: HTMLElement) {
  close();
  const options = instances.get(target)?.options;
  if (!options || options.disabled || !options.text.trim()) return;

  const controller = new AbortController();
  const { signal } = controller;
  const current: Active = { target, controller, describedBy: target.getAttribute("aria-describedby") };
  active = current;

  addEventListener("scroll", () => close(), { capture: true, passive: true, signal });
  addEventListener("resize", () => close(), { signal });
  addEventListener("keydown", (e) => e.key === "Escape" && close(), { signal });
  addEventListener("blur", () => close(), { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "hidden") close();
    },
    { signal },
  );

  current.timer = setTimeout(() => {
    const el = render(current);
    if (el && typeof el.animate === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.animate(
        [
          { opacity: 0, scale: "0.96" },
          { opacity: 1, scale: "1" },
        ],
        { duration: 140, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
      );
    }
  }, options.delay ?? 300);
}

export function createTooltipDirective(defaults: Omit<TooltipOptions, "text"> = {}): Directive<HTMLElement, Value> {
  const normalize = (v: Value): TooltipOptions => (typeof v === "object" && v ? { ...defaults, ...v } : { ...defaults, text: v ?? "" });

  return {
    mounted(target, { value }) {
      const controller = new AbortController();
      const { signal } = controller;
      instances.set(target, { options: normalize(value), controller });

      target.addEventListener("mouseenter", () => open(target), { signal });
      target.addEventListener("mouseleave", () => close(target), { signal });
      target.addEventListener(
        "focusin",
        (e) => {
          if (matchesFocusVisible(e.target)) open(target);
        },
        { signal },
      );
      target.addEventListener("focusout", () => close(target), { signal });
      target.addEventListener("pointerdown", () => close(target), { signal });
    },
    updated(target, { value }) {
      const instance = instances.get(target);
      if (!instance) return;
      const previous = instance.options;
      const next = normalize(value);
      instance.options = next;
      const keys = ["text", "placement", "offset", "class", "disabled"] as const;
      if (active?.target === target && active.element && keys.some((k) => previous[k] !== next[k])) {
        render(active);
      }
    },
    unmounted(target) {
      close(target);
      instances.get(target)?.controller.abort();
      instances.delete(target);
    },
    getSSRProps: () => ({}),
  };
}

export const vAppTooltip = createTooltipDirective();
