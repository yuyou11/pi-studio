// Scrollbars stay hidden until the user scrolls: one capture-phase listener marks the
// scrolling element with `data-scrolling` (see globals.css) and clears it shortly after.
// While a pointer is held down (for example dragging a native scrollbar), the bar stays
// visible and every scroll event counts as user-driven until release.
const HIDE_AFTER = 900;
const USER_SCROLL_INTENT_MS = 100;
const SCROLL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp', ' ']);
const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
const userScrollIntent = new WeakMap<Element, number>();
const activePointers = new Set<number>();

const pointerHeld = () => activePointers.size > 0;

/** Whether a recent input event explains a scroll event on this element. */
export const hasUserScrollIntent = (el: Element) => {
  if (pointerHeld()) return true;
  const until = userScrollIntent.get(el);
  return until !== undefined && until >= performance.now();
};

/** Mark a scroll surface as responding to a recent input; also used for input on its rendered scrollbar. */
export const markUserScrollIntent = (target: EventTarget | null) => {
  const start = target instanceof Element ? target : document.scrollingElement;
  if (!start) return;
  const until = performance.now() + USER_SCROLL_INTENT_MS;
  for (let el: Element | null = start; el; el = el.parentElement) userScrollIntent.set(el, until);
};

/** The element a keyboard-driven scroll of the current selection would start from. */
const selectionAnchorElement = () => {
  const anchor = window.getSelection()?.anchorNode;
  if (!anchor) return null;
  return anchor instanceof Element ? anchor : anchor.parentElement;
};

document.addEventListener('wheel', (e) => markUserScrollIntent(e.target), { capture: true, passive: true });
document.addEventListener('touchstart', (e) => markUserScrollIntent(e.target), { capture: true, passive: true });
document.addEventListener('touchmove', (e) => markUserScrollIntent(e.target), { capture: true, passive: true });
document.addEventListener(
  'pointerdown',
  (e) => {
    activePointers.add(e.pointerId);
    markUserScrollIntent(e.target);
  },
  { capture: true, passive: true },
);
const releasePointer = (e: PointerEvent) => {
  activePointers.delete(e.pointerId);
};
document.addEventListener('pointerup', releasePointer, { capture: true, passive: true });
document.addEventListener('pointercancel', releasePointer, { capture: true, passive: true });
window.addEventListener('blur', () => activePointers.clear());
document.addEventListener(
  'keydown',
  (e) => {
    if (!SCROLL_KEYS.has(e.key)) return;
    markUserScrollIntent(e.target);
    // With focus on the document itself (for example after clicking transcript text), the browser
    // scrolls the scrollable ancestor of the selection rather than the event target.
    if (e.target === document.body || e.target === document.documentElement)
      markUserScrollIntent(selectionAnchorElement());
  },
  { capture: true, passive: true },
);

document.addEventListener(
  'scroll',
  (e) => {
    const el = e.target instanceof Element ? e.target : document.scrollingElement;
    if (!el) return;
    if (!hasUserScrollIntent(el)) return;
    if (!el.hasAttribute('data-scrolling')) el.setAttribute('data-scrolling', '');
    clearTimeout(timers.get(el));
    const hide = () => {
      if (pointerHeld()) {
        timers.set(el, setTimeout(hide, HIDE_AFTER));
        return;
      }
      timers.delete(el);
      el.removeAttribute('data-scrolling');
    };
    timers.set(el, setTimeout(hide, HIDE_AFTER));
  },
  { capture: true, passive: true },
);
