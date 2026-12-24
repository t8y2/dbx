import type { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { uiTuning } from "@/lib/app/uiTuning";
import { appendDebugLog } from "@/lib/backend/debugLog";
import { normalizeMultilineImeText, toMultilineImeEditorText } from "./queryEditorMultilineIme";

/**
 * macOS 26/27 asks the web view to serialize the browser selection into an
 * attributed string whenever the pointer dwells over text services (the
 * Writing Tools check that follows a text selection). Resolving that string
 * means a colour lookup per styled run, so one request over a few hundred
 * highlighted lines of SQL costs well over 100 ms of web process main thread
 * time — and while one of the app's own menus sits on top of the selection
 * every pointer move over that menu asks again, which saturates the main
 * thread and makes right click, Esc and the whole window feel frozen.
 *
 * The browser selection does not have to cover the selection for the editor to
 * behave: CodeMirror paints the selection itself (`trimmedSelectionLayer`, and
 * `drawSelection` keeps the native one transparent), it copies from its own
 * state, and it ignores a selection parked outside its content element. So the
 * browser selection is parked on the editor chrome while an overlay menu covers
 * the editor, for as long as a pointer gesture is dragging a selection out, and
 * restored as soon as the menu closes or the pointer is released. On
 * macOS desktop a view plugin also holds any long selection for as long as it
 * exists, focused or not: a parked selection that survives focus loss cannot be
 * published again by a focus repair or by CodeMirror's next write, which is what
 * kept long documents stuttering with third-party fonts installed. Its
 * collapsed caret stays inside the editable so native input without a keydown
 * still arrives. The observer cache is updated together with that caret so
 * CodeMirror does not mistake the parked position for a user selection.
 *
 * A park never collapses a selection that already belongs to another element,
 * so a long editor selection can stay parked while the user selects text in the
 * grid, a chat, or a settings field.
 *
 * The drag is the case that is easiest to misread from a bug report: sweeping
 * the pointer to the edge of the editor autoscrolls and never leaves the
 * pointer on the text, so it stays smooth, while moving back up into the
 * already selected lines pays the serialization cost on every mouse move
 * (smooth in Chrome/Blink, which does not make that request at all).
 *
 * Parking outside `contentDOM` is what makes CodeMirror leave the editor state
 * alone (it maps a foreign selection back to the selection it already has), so
 * the parked selection stays where it is, but it also means CodeMirror's own
 * `copy`/`cut` handler declines the event — see `handleParkedClipboardEvent`,
 * which supplies the clipboard text in that window.
 */

/**
 * Selections shorter than this are serialized cheaply enough that parking them
 * outside a gesture would only trade a measurable cost for an invisible one.
 * A pointer drag is the exception — see `keepNativeSelectionParkedDuringDrag`.
 */
export const NATIVE_SELECTION_PARK_MIN_CHARS = 1000;

/** Whether the editor's primary selection is long enough to be worth parking. */
export function isLargeEditorSelection(currentView: EditorView): boolean {
  const main = currentView.state.selection.main;
  return !main.empty && main.to - main.from >= NATIVE_SELECTION_PARK_MIN_CHARS;
}

export interface EditorNativeSelectionPark {
  /** Release ownership; skip restoration during view updates or teardown. */
  release(restoreSelection?: boolean): void;
}

export interface EditorNativeSelectionDragParkOptions extends EditorNativeSelectionParkOptions {
  /**
   * Parking is suspended while this returns false, which lets a caller keep one
   * handle for a whole gesture and still let a short selection behave normally.
   */
  shouldKeepParked?: () => boolean;
  /**
   * Whether CodeMirror's own browser-selection writes are suspended while the
   * park holds. Dragging and persistent keyboard selections need this to avoid
   * re-collapsing ranges that CodeMirror writes back on each update. See
   * `suppressEditorSelectionWrites`.
   */
  suppressEditorSelectionWrites?: boolean;
}

export interface EditorNativeSelectionParkOptions {
  /**
   * Applied to the text the parked copy path puts on the clipboard. Pass the
   * same normalizer the editor registers as `EditorView.clipboardOutputFilter`
   * (DBX rewrites line endings there) so copying with the menu open matches
   * copying with it closed. Injected rather than read from the facet so this
   * module never pulls CodeMirror into the startup bundle.
   */
  finalizeClipboardText?: (text: string) => string;
}

/**
 * Mirrors CodeMirror's own root handling: shadow roots only expose
 * `getSelection` on some browsers, otherwise the owner document holds it.
 */
export function editorRootSelection(currentView: EditorView): Selection | null {
  const root = currentView.root as unknown as ShadowRoot & { getSelection?: () => Selection | null };
  if (root.nodeType !== 11) return (root as unknown as Document).getSelection();
  if (typeof root.getSelection === "function") return root.getSelection() ?? null;
  return root.ownerDocument?.getSelection() ?? null;
}

function isParkedEditorSelection(currentView: EditorView, selection: Selection): boolean {
  return (selection.anchorNode === currentView.dom || selection.anchorNode === currentView.contentDOM) && selection.focusNode === selection.anchorNode && selection.anchorOffset === 0 && selection.focusOffset === 0;
}

/**
 * Whether the browser selection was left where a park put it, so that
 * CodeMirror can no longer see it.
 *
 * CodeMirror copies, cuts and pastes only while the browser selection sits
 * inside `contentDOM`. A park moves it onto the editor chrome, and the restore
 * after the park is what brings it back, so the restore must recognise every
 * way a parked selection can look rather than only the exact coordinates it was
 * given: a platform may report the collapse at another offset or node than the
 * one requested, and a restore that insists on the requested coordinates then
 * leaves the selection stranded outside the content. CodeMirror's observer
 * still considers it in sync, so nothing ever writes it again and Cmd+C/Cmd+V
 * quietly do nothing until the user selects again.
 *
 * A selection inside a different field of the editor chrome (the search panel
 * input) belongs to that field, not to a park, and is left alone.
 */
function isDisplacedEditorSelection(currentView: EditorView, selection: Selection): boolean {
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode) return false;
  if (isParkedEditorSelection(currentView, selection)) return true;
  if (!currentView.dom.contains(anchorNode) || !currentView.dom.contains(focusNode)) return false;
  if (currentView.contentDOM.contains(anchorNode) && currentView.contentDOM.contains(focusNode)) return false;
  const focused = (currentView.root as unknown as DocumentOrShadowRoot).activeElement;
  return !focused || focused === currentView.contentDOM || !currentView.dom.contains(focused);
}

interface EditorViewSelectionInternals {
  docView?: { updateSelection?: (mustRead?: boolean, fromPointer?: boolean) => void };
  observer?: {
    selectionRange: { focusNode: Node | null };
    readSelectionRange: () => boolean;
    ignore?: (write: () => void) => void;
    setSelectionRange?: (anchor: { node: Node; offset: number }, head: { node: Node; offset: number }) => void;
  };
}

const UPDATE_SELECTION = "updateSelection";
const selectionWriteSuppressions = new WeakMap<EditorView, { users: number; restore: () => void }>();

/**
 * Stops CodeMirror from writing its selection into the browser while parked.
 *
 * Parking alone is not enough for a drag. CodeMirror rewrites the browser
 * selection whenever it differs from the editor state, and a parked selection
 * always differs, so every pointer move issues a fresh `collapse` inside the
 * editable — which is exactly the operation that costs tens of milliseconds on
 * macOS 26/27. Measured on a 2500 line document: 21 writes over a 300 line
 * drag, 23–167 ms each, all of the web process main thread. Those writes buy
 * nothing while parked: CodeMirror draws and copies the selection from its own
 * state, a parked selection is by definition not what the user sees.
 *
 * The suppression is narrow on purpose — it shadows the single method that
 * performs the write and keeps its read half, so CodeMirror still notices a
 * selection the browser moved on its own. It is restored by the park's
 * `release()`, and it refuses to touch a view whose internals do not look like
 * the ones it was written against.
 */
function suppressEditorSelectionWrites(currentView: EditorView): (() => void) | null {
  const existing = selectionWriteSuppressions.get(currentView);
  if (existing) {
    existing.users++;
    return () => releaseSelectionWriteSuppression(currentView);
  }
  const internals = currentView as unknown as EditorViewSelectionInternals;
  const docView = internals.docView;
  const observer = internals.observer;
  if (!docView || typeof docView[UPDATE_SELECTION] !== "function" || !observer) return null;
  // Never clobber a patch somebody else owns; without our shadow the prototype
  // method is what CodeMirror calls, and that is exactly what we restore.
  if (Object.prototype.hasOwnProperty.call(docView, UPDATE_SELECTION)) return null;
  const updateSelection = docView[UPDATE_SELECTION];
  const suppressed = (mustRead?: boolean, fromPointer?: boolean) => {
    // A press can collapse the previous selection before mouseup. Native input
    // without keydown already targets this caret. Let CodeMirror publish it,
    // and any new range that starts before the next parking frame.
    const focus = observer.selectionRange.focusNode;
    if (currentView.state.selection.main.empty || (focus !== currentView.contentDOM && focus !== currentView.dom)) {
      return updateSelection.call(docView, mustRead, fromPointer);
    }
    if (mustRead || !observer.selectionRange.focusNode) observer.readSelectionRange();
  };
  docView[UPDATE_SELECTION] = suppressed;
  selectionWriteSuppressions.set(currentView, {
    users: 1,
    restore: () => {
      if (docView[UPDATE_SELECTION] === suppressed) delete docView[UPDATE_SELECTION];
    },
  });
  return () => releaseSelectionWriteSuppression(currentView);
}

function releaseSelectionWriteSuppression(currentView: EditorView) {
  const suppression = selectionWriteSuppressions.get(currentView);
  if (!suppression || --suppression.users > 0) return;
  suppression.restore();
  selectionWriteSuppressions.delete(currentView);
}

function canGuardNativeSelection(currentView: EditorView) {
  const { docView, observer } = currentView as unknown as EditorViewSelectionInternals;
  return (
    !!docView &&
    typeof docView.updateSelection === "function" &&
    !!observer &&
    typeof observer.ignore === "function" &&
    typeof observer.setSelectionRange === "function" &&
    typeof observer.readSelectionRange === "function" &&
    (!Object.prototype.hasOwnProperty.call(docView, UPDATE_SELECTION) || selectionWriteSuppressions.has(currentView))
  );
}

function parkSelection(currentView: EditorView, selection: Selection, insideContent: boolean): void {
  try {
    // Menus and drags use the editor chrome; persistent keyboard selections
    // keep an editable caret so WebKit still delivers native beforeinput.
    ignoreEditorSelectionChange(currentView, () => selection.collapse(insideContent ? currentView.contentDOM : currentView.dom, 0));
  } catch {
    // WebKit rejects a collapse whose node disappeared between layout passes.
  }
}

function restoreSelectionFromState(currentView: EditorView, selection: Selection): void {
  try {
    const main = currentView.state.selection.main;
    const anchor = currentView.domAtPos(main.anchor);
    const head = main.empty ? anchor : currentView.domAtPos(main.head);
    ignoreEditorSelectionChange(currentView, () => {
      selection.collapse(anchor.node, anchor.offset);
      if (!main.empty) selection.extend(head.node, head.offset);
    });
  } catch {
    // WebKit refuses `extend` when the target moved in the meantime; the next
    // selection change makes CodeMirror rewrite the browser selection anyway.
    // Until then the selection stays outside the content, which is exactly the
    // state that makes copy and paste do nothing, so leave a trace for reports.
    appendDebugLog("info", "[DBX][QueryEditor:native-selection:restore-failed]", {});
  }
}

function ignoreEditorSelectionChange(currentView: EditorView, write: () => void) {
  const observer = (currentView as unknown as EditorViewSelectionInternals).observer;
  if (observer?.ignore) {
    observer.ignore(() => {
      write();
      const selection = editorRootSelection(currentView);
      // Reading instead of setting can invoke CodeMirror's focus repair and
      // publish the long selection again during the first 200ms after focus.
      if (selection?.anchorNode && selection.focusNode) observer.setSelectionRange?.({ node: selection.anchorNode, offset: selection.anchorOffset }, { node: selection.focusNode, offset: selection.focusOffset });
    });
  } else write();
}

/**
 * The text CodeMirror would put on the clipboard for the current state.
 *
 * Mirrors CodeMirror's `copiedRange` (join the non-empty ranges with the
 * document line break, then run the app's output filter) so a copy taken while
 * the selection is parked is byte-identical to a copy taken while it is not.
 */
function copiedEditorText(currentView: EditorView, finalizeText: (text: string) => string): { text: string; ranges: { from: number; to: number }[] } | null {
  const { state } = currentView;
  const parts: string[] = [];
  const ranges: { from: number; to: number }[] = [];
  for (const range of state.selection.ranges) {
    if (range.empty) continue;
    parts.push(state.sliceDoc(range.from, range.to));
    ranges.push({ from: range.from, to: range.to });
  }
  if (!parts.length) return null;
  return { text: finalizeText(parts.join(state.lineBreak)), ranges };
}

/**
 * Fills the clipboard for a `copy`/`cut` that CodeMirror declined.
 *
 * CodeMirror's handler only acts when the browser selection sits inside
 * `contentDOM` (`handlers.copy` bails out on `hasSelection(view.contentDOM,
 * …)`), which a parked selection deliberately is not. Without this the user
 * would copy the parked caret instead of the visible selection.
 *
 * The app's own menus close on the first non-modifier keydown, so a Cmd+C
 * normally releases the park before the copy lands and never reaches here;
 * this covers the copies that arrive while the selection is still parked
 * (clicking a copy item, platform-initiated copies).
 */
function handleParkedClipboardEvent(currentView: EditorView, finalizeClipboardText: (text: string) => string, released: () => boolean, event: ClipboardEvent): void {
  if (released() || event.defaultPrevented) return;
  // `copy`/`cut` fire on the focused element; a parked selection only exists
  // while the editor owns the interaction, so anything else is somebody else's.
  const target = event.target as Node | null;
  if (target && !currentView.dom.contains(target)) return;
  const payload = copiedEditorText(currentView, finalizeClipboardText);
  if (!payload) return;
  const data = event.clipboardData;
  if (!data) return;
  data.clearData();
  data.setData("text/plain", payload.text);
  if (event.type === "cut" && !currentView.state.readOnly) currentView.dispatch({ changes: payload.ranges, scrollIntoView: true, userEvent: "delete.cut" });
  event.preventDefault();
}

/**
 * The machinery the menu, drag and keyboard parking windows share.
 *
 * Parking is idempotent and self-healing: the browser can put a selection back
 * into the editor on its own (focus, a redraw, the platform moving a caret), so
 * the collapse is repeated for as long as the window lasts. Reading `anchorNode`
 * costs no layout, so the frame loop is cheap enough to run for the length of a
 * gesture. A drag park additionally stops CodeMirror from writing the browser
 * selection at all while it holds — see `suppressEditorSelectionWrites` — which
 * is what removes the per-pointer-move cost of re-collapsing a large selection.
 */
interface NativeSelectionParkConfig {
  /** Whether the window should still hold. Re-read on every frame. */
  shouldKeepParked: () => boolean;
  finalizeClipboardText: (text: string) => string;
  /** See `suppressEditorSelectionWrites`. */
  suppressWrites?: boolean;
  insideContent?: boolean;
  /**
   * For long selections, restore on the next frame instead of inside
   * `release()`, and skip the restore when the browser selection is no longer
   * parked by then.
   *
   * A gesture ends by dispatching: CodeMirror collapses the selection for a
   * click and rewrites the browser selection for a drag. Either way its own
   * write lands first, after which there is nothing left to restore — and
   * restoring first would put the whole long selection back into the browser
   * only to have CodeMirror write over it. On macOS 26/27 each of those writes
   * is the expensive text-services operation this module exists to avoid, so a
   * click that clears a long drag paid for three of them. The frame is the
   * safety net for the gestures that end without any dispatch — a release
   * outside the window, a focus change — where the parked selection would
   * otherwise stay parked. The restore re-reads the editor state when it runs.
   */
  deferReleaseRestore?: boolean;
}

/**
 * Overlapping windows share ownership. Restore only after the last one ends,
 * and never let a deferred restore run underneath a newer parking window.
 */
const editorParks = new WeakMap<EditorView, { generation: number; active: Set<() => void>; outside: number }>();

function createNativeSelectionPark(currentView: EditorView, config: NativeSelectionParkConfig): EditorNativeSelectionPark {
  const { shouldKeepParked, finalizeClipboardText, suppressWrites = false, deferReleaseRestore = false, insideContent = false } = config;
  let parks = editorParks.get(currentView);
  if (!parks) editorParks.set(currentView, (parks = { generation: 0, active: new Set(), outside: 0 }));
  parks.generation++;
  if (!insideContent) parks.outside++;
  const doc = currentView.dom.ownerDocument;
  const win = doc.defaultView ?? window;
  let released = false;
  let frame = 0;
  let parkedOnce = false;
  let parkedSince = 0;
  let restoreWrites: (() => void) | null = null;

  const park = () => {
    if (released || !shouldKeepParked()) return;
    const selection = editorRootSelection(currentView);
    // Only ever collapse a selection that already belongs to the editor. A park
    // can outlive focus now, and the user may be selecting text in the grid or
    // a chat while it is held: re-collapsing there would steal that selection
    // every frame.
    if (!selection || !selection.anchorNode || !currentView.dom.contains(selection.anchorNode)) return;
    if (suppressWrites && !restoreWrites) restoreWrites = suppressEditorSelectionWrites(currentView);
    if (insideContent && !restoreWrites) return;
    const parkInsideContent = insideContent && parks.outside === 0;
    const target = parkInsideContent ? currentView.contentDOM : currentView.dom;
    if (!isParkedEditorSelection(currentView, selection) || selection.anchorNode !== target) parkSelection(currentView, selection, parkInsideContent);
    if (!parkedOnce) {
      parkedOnce = true;
      parkedSince = performance.now();
      // Kept for field diagnosis: it only writes while debug logging is
      // switched on, and it is the one line that shows whether the parking
      // window was even entered when somebody reports the editor stuttering.
      appendDebugLog("info", "[DBX][QueryEditor:native-selection:park]", {
        chars: currentView.state.selection.main.to - currentView.state.selection.main.from,
        suppressesEditorWrites: !!restoreWrites,
      });
    }
  };
  parks.active.add(park);
  park();

  const onCopy = (event: ClipboardEvent) => handleParkedClipboardEvent(currentView, finalizeClipboardText, () => released, event);
  // `copy`/`cut` bubble through the document, so listening there catches the
  // event no matter which editor chrome inside the view holds focus.
  doc.addEventListener("copy", onCopy);
  doc.addEventListener("cut", onCopy);

  const keepParked = () => {
    if (released) return;
    park();
    frame = win.requestAnimationFrame(keepParked);
  };
  frame = win.requestAnimationFrame(keepParked);

  return {
    release(restoreSelection = true) {
      if (released) return;
      released = true;
      doc.removeEventListener("copy", onCopy);
      doc.removeEventListener("cut", onCopy);
      win.cancelAnimationFrame(frame);
      restoreWrites?.();
      restoreWrites = null;
      parks.active.delete(park);
      if (!insideContent) parks.outside--;
      for (const refreshPark of parks.active) refreshPark();
      const generation = parks.generation;
      const restore = () => {
        if (parks.active.size || generation !== parks.generation) return;
        const live = editorRootSelection(currentView);
        if (live && isDisplacedEditorSelection(currentView, live)) restoreSelectionFromState(currentView, live);
      };
      if (restoreSelection) {
        // WebKit can insert at the parked offset zero before the next frame.
        // Only long selections need to avoid the cost of restoring on mouseup.
        if (deferReleaseRestore && isLargeEditorSelection(currentView)) win.requestAnimationFrame(restore);
        else restore();
      }
      if (parkedOnce) {
        // Field diagnosis for "the selection took seconds to clear": how long a
        // park lived says whether a gesture was still parked while the user
        // thought it had ended, and how many frame-collapses it took.
        appendDebugLog("info", "[DBX][QueryEditor:native-selection:release]", {
          ms: Math.round(performance.now() - parkedSince),
          chars: currentView.state.selection.main.to - currentView.state.selection.main.from,
          suppressedEditorWrites: suppressWrites,
        });
      }
    },
  };
}

/**
 * Parks the browser selection while an overlay menu covers the editor.
 *
 * @returns a handle that restores the browser selection, or `null` when there
 * was nothing worth parking.
 */
export function parkEditorNativeSelection(currentView: EditorView, options: EditorNativeSelectionParkOptions = {}): EditorNativeSelectionPark | null {
  if (!isLargeEditorSelection(currentView)) return null;
  const selection = editorRootSelection(currentView);
  if (!selection || !selection.anchorNode || !currentView.dom.contains(selection.anchorNode)) return null;
  return createNativeSelectionPark(currentView, { shouldKeepParked: () => true, finalizeClipboardText: options.finalizeClipboardText ?? ((text: string) => text) });
}

/**
 * How long a scroll may go without another event before the scroll park is
 * released. Long enough to bridge the gaps between wheel notches and between
 * momentum frames, short enough that the browser selection is back before a
 * user who stopped scrolling would notice anything missing.
 */
export const NATIVE_SELECTION_SCROLL_PARK_IDLE_MS = 200;

export interface EditorNativeSelectionScrollParkOptions extends EditorNativeSelectionParkOptions {
  /** Override {@link NATIVE_SELECTION_SCROLL_PARK_IDLE_MS}; read once. */
  idleMs?: number;
}

/**
 * Parks the browser selection while a long selection is being scrolled.
 *
 * Scrolling a selection long enough to be worth parking costs the same
 * per-run text-services operation the drag park exists for, and it costs it on
 * every scroll event rather than on every pointer move, which is what makes
 * scrolling a select-all document stall for a second at a time. Nothing about
 * the scroll needs the browser selection: CodeMirror paints the selection
 * itself, the viewport moves without it, and it is handed back to CodeMirror
 * the moment the scroll goes quiet.
 *
 * The park lives for the length of a scroll burst — from the first `wheel` or
 * `scroll` event until {@link NATIVE_SELECTION_SCROLL_PARK_IDLE_MS} after the
 * last one — and only while the editor's own selection is long enough for the
 * park to be worth it. `scroll` is what covers a scrollbar drag and a keyboard
 * scroll, neither of which produces a `wheel` event; the first non-modifier key
 * ends the burst as well, so typing quickly after a scroll never lands inside a
 * parked window.
 *
 * @returns a cleanup function that removes the listeners and releases the park.
 */
export function keepNativeSelectionParkedWhileScrolling(currentView: EditorView, options: EditorNativeSelectionScrollParkOptions = {}): () => void {
  const idleMs = options.idleMs ?? NATIVE_SELECTION_SCROLL_PARK_IDLE_MS;
  const doc = currentView.dom.ownerDocument;
  let park: EditorNativeSelectionPark | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const release = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    park?.release();
    park = null;
  };

  // A burst re-parks as soon as the wheel turns again, so the handle is created
  // once per burst and reused: creating one per event would add a frame loop
  // and a pair of clipboard listeners per notch.
  const holdParked = () => {
    if (!park && isLargeEditorSelection(currentView)) {
      park = createNativeSelectionPark(currentView, {
        shouldKeepParked: () => isLargeEditorSelection(currentView),
        suppressWrites: true,
        finalizeClipboardText: options.finalizeClipboardText ?? ((text: string) => text),
      });
    }
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      release();
    }, idleMs);
  };

  const endBurstOnKey = (event: KeyboardEvent) => {
    if (event.key === "Shift" || event.key === "Alt" || event.key === "Control" || event.key === "Meta") return;
    release();
  };

  // A press anywhere ends the burst before anything else reads the selection:
  // a click places a caret and a press on selected text starts the drag park,
  // and either one wants the browser selection back under CodeMirror's control.
  // Captured on the document so it releases ahead of the drag guard's own
  // capture listener on `contentDOM`.
  const endBurstOnPointerDown = () => release();

  // Read-only listeners: parking must never change how a scroll behaves. The
  // scrollbar drag that `scroll` covers also arrives here as a `wheel`-less
  // pointer gesture, which is why the guard is not built on the pointer.
  currentView.scrollDOM.addEventListener("wheel", holdParked, { passive: true });
  currentView.scrollDOM.addEventListener("scroll", holdParked, { passive: true });
  doc.addEventListener("keydown", endBurstOnKey, true);
  doc.addEventListener("pointerdown", endBurstOnPointerDown, true);

  return () => {
    currentView.scrollDOM.removeEventListener("wheel", holdParked);
    currentView.scrollDOM.removeEventListener("scroll", holdParked);
    doc.removeEventListener("keydown", endBurstOnKey, true);
    doc.removeEventListener("pointerdown", endBurstOnPointerDown, true);
    release();
  };
}

/**
 * Parks the browser selection for the length of a pointer gesture.
 *
 * Call this on pointer down and `release()` on pointer up: the browser
 * selection stays parked for as long as the gesture has selected anything. The
 * length threshold the other windows use does not apply here: a drag pays the
 * serialization once per pointer move rather than once, so even the few dozen
 * highlighted lines of a typical drag (well under
 * {@link NATIVE_SELECTION_PARK_MIN_CHARS}) were enough to stall it on macOS
 * 26/27, and nothing about a drag needs the browser selection — the editor
 * draws it, copies it from its own state, and gets it back on release. A click
 * that never selects anything is left alone. The editor keeps its own selection
 * while this runs, so the highlight, the selection that survives the release
 * and the text on the clipboard are unchanged.
 */
export function keepNativeSelectionParkedDuringDrag(currentView: EditorView, options: EditorNativeSelectionDragParkOptions = {}): EditorNativeSelectionPark {
  return createNativeSelectionPark(currentView, {
    shouldKeepParked: () => !currentView.state.selection.main.empty && (options.shouldKeepParked?.() ?? true),
    finalizeClipboardText: options.finalizeClipboardText ?? ((text: string) => text),
    suppressWrites: options.suppressEditorSelectionWrites ?? true,
    // Keep the caret inside the editable during a drag. Chromium pulls a
    // caret parked on the editor chrome back into the content and CodeMirror
    // can mistake that move for a real selection change.
    insideContent: true,
    // A gesture ends by dispatching a selection change, and that write is both
    // the correct one and the cheap one to land first. See `deferReleaseRestore`.
    deferReleaseRestore: true,
  });
}

export function applyParkedEditorInput(view: EditorView, inputHandler: typeof EditorView.inputHandler, replacementText: string, inputType: string) {
  const text = normalizeMultilineImeText(replacementText);
  const insertDoc = toMultilineImeEditorText(view.state, text);
  const selection = view.state.selection.main;
  const userEvent = inputType.startsWith("delete") ? "delete.selection" : "input.type";
  const insert = () => view.state.update({ ...view.state.replaceSelection(insertDoc), scrollIntoView: true, userEvent });
  if (!view.state.facet(inputHandler).some((handler) => handler(view, selection.from, selection.to, text, insert))) view.dispatch(insert());
}

export function createQueryEditorNativeSelectionGuard(
  plugin: typeof ViewPlugin,
  options: EditorNativeSelectionParkOptions & {
    enabled: boolean;
    inputHandler: typeof EditorView.inputHandler;
    /**
     * Hold a long selection parked for as long as it exists instead of only
     * while the editor has focus. Defaults to the `uiTuning` dial; pass an
     * explicit value in tests.
     */
    parkLongSelections?: boolean;
  },
) {
  if (!options.enabled) return [];
  const parkLongSelections = options.parkLongSelections ?? uiTuning.value.nativeSelectionParkLongSelections;
  return plugin.fromClass(
    class {
      private park: EditorNativeSelectionPark | null = null;
      private frame = 0;
      private nativeInputPending = false;
      private composing = false;
      private win: Window;

      constructor(private currentView: EditorView) {
        this.win = currentView.dom.ownerDocument.defaultView ?? window;
        const content = currentView.contentDOM;
        content.addEventListener("keydown", this.onKeyDown, true);
        content.addEventListener("beforeinput", this.onBeforeInput, true);
        content.addEventListener("compositionstart", this.onCompositionStart, true);
        content.addEventListener("compositionend", this.onCompositionEnd, true);
        content.addEventListener("focus", this.onFocus);
        content.addEventListener("blur", this.onBlur);
        this.scheduleSync();
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet) this.nativeInputPending = false;
        this.sync();
      }

      private browserSelectionInsideEditor() {
        const selection = editorRootSelection(this.currentView);
        const anchor = selection?.anchorNode ?? null;
        return !!anchor && this.currentView.dom.contains(anchor);
      }

      private canPark = () => {
        if (this.nativeInputPending || this.composing || this.currentView.compositionStarted) return false;
        if (!isLargeEditorSelection(this.currentView)) return false;
        if (!parkLongSelections) return this.currentView.hasFocus;
        // A parked caret already lives in the editor chrome, so an unfocused
        // editor still owns the browser selection as long as nothing else
        // claimed it (see the ownership check in `createNativeSelectionPark`).
        return this.currentView.hasFocus || this.browserSelectionInsideEditor();
      };

      private sync() {
        if (!this.canPark() || !canGuardNativeSelection(this.currentView)) {
          this.release(false);
          return;
        }
        // ViewPlugin.update runs before DocView publishes the new selection;
        // an updateListener would allow the first expensive native write.
        this.park ??= createNativeSelectionPark(this.currentView, {
          shouldKeepParked: this.canPark,
          finalizeClipboardText: options.finalizeClipboardText ?? ((text: string) => text),
          suppressWrites: true,
          insideContent: true,
        });
      }

      private release(restoreSelection: boolean) {
        this.park?.release(restoreSelection);
        this.park = null;
      }

      private scheduleSync = () => {
        this.win.cancelAnimationFrame(this.frame);
        this.frame = this.win.requestAnimationFrame(() => {
          this.frame = 0;
          this.nativeInputPending = false;
          this.sync();
        });
      };

      private onNativeInput = () => {
        this.nativeInputPending = true;
        this.release(true);
        this.scheduleSync();
      };

      private onBeforeInput = (event: InputEvent) => {
        if (event.defaultPrevented) return;
        const replacementText = event.inputType === "insertText" || event.inputType === "insertReplacementText" ? event.data : event.inputType === "insertLineBreak" || event.inputType === "insertParagraph" ? "\n" : event.inputType.startsWith("delete") ? "" : null;
        if (this.park && event.cancelable && !event.isComposing && !this.currentView.state.readOnly && replacementText !== null) {
          event.preventDefault();
          // WebKit snapshots the native target before beforeinput. Restoring
          // here is too late for dictation/emoji input without a keydown.
          applyParkedEditorInput(this.currentView, options.inputHandler, replacementText, event.inputType);
          return;
        }
        this.onNativeInput();
      };

      private onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || ((event.metaKey || event.ctrlKey) && !event.getModifierState("AltGraph"))) return;
        if (event.key.length === 1 || ["Enter", "Backspace", "Delete", "Dead", "Process", "Unidentified"].includes(event.key) || event.isComposing || event.keyCode === 229) this.onNativeInput();
      };

      private onCompositionStart = () => {
        this.composing = true;
        this.onNativeInput();
      };

      private onCompositionEnd = () => {
        this.composing = false;
        this.scheduleSync();
      };

      private onBlur = () => {
        this.nativeInputPending = false;
        // Keep a long selection parked after focus leaves: the park already
        // left a collapsed caret behind, and releasing here is what let a focus
        // repair or the next CodeMirror write publish the full range again —
        // the macOS 26/27 serialization cost scales with that range, so a
        // third-party font turned it into a multi-second stall. Short
        // selections and the `uiTuning` kill switch still hand it back.
        if (!parkLongSelections) {
          this.release(false);
          return;
        }
        this.sync();
        // Field diagnosis for a report of "selecting then executing stalls":
        // this line shows whether a long selection was still parked after the
        // click moved focus to the execute button.
        if (this.park) {
          const main = this.currentView.state.selection.main;
          appendDebugLog("info", "[DBX][QueryEditor:native-selection:hold]", { chars: main.to - main.from });
        }
      };

      private onFocus = () => {
        this.sync();
        this.scheduleSync();
      };

      destroy() {
        this.win.cancelAnimationFrame(this.frame);
        const content = this.currentView.contentDOM;
        content.removeEventListener("keydown", this.onKeyDown, true);
        content.removeEventListener("beforeinput", this.onBeforeInput, true);
        content.removeEventListener("compositionstart", this.onCompositionStart, true);
        content.removeEventListener("compositionend", this.onCompositionEnd, true);
        content.removeEventListener("focus", this.onFocus);
        content.removeEventListener("blur", this.onBlur);
        this.release(false);
      }
    },
  );
}
