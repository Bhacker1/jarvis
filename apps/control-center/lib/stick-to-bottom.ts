"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** The reader re-joins the stream once they scroll back to within this many px of the end. */
const NEAR_PX = 80;
/** A scroll is the reader's for this long after their last input; one that keeps moving
 *  (momentum, smooth scrolling) renews it. */
const GESTURE_MS = 1000;
/** After an upward gesture, do not pin for this long, so growing content cannot undo the
 *  scroll before it lands. */
const HOLD_MS = 250;
const UP_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);

/**
 * Keeps a scrolling list on its newest content: pinned to the bottom while the reader is
 * there, however the content grows (new rows, streamed text, late layout), and left alone
 * once the reader scrolls away.
 *
 * Only the reader's own input (wheel, touch, scroll keys, dragging the scrollbar) can
 * un-stick it. A `scroll` event alone never does: the one caused by a pin arrives a frame
 * late, by which time the list may have grown again, so it reads as "far from the bottom".
 *
 * Returns `follow()`, which sticks again (conversation switched, message sent).
 */
export function useStickToBottom(listRef: RefObject<HTMLElement | null>, content: unknown): () => void {
  const state = useRef({ stick: true, lastTop: 0, userUntil: 0, holdUntil: 0, thumb: false });

  const pin = useCallback(() => {
    const el = listRef.current;
    const st = state.current;
    if (!el || !st.stick || st.thumb || performance.now() < st.holdUntil) return;
    el.scrollTop = el.scrollHeight;
    st.lastTop = el.scrollTop;
  }, [listRef]);

  // New content: pin before the browser paints, so it is never seen un-pinned.
  useLayoutEffect(pin, [pin, content]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const st = state.current;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;

    /** The reader is scrolling; `up` when the gesture can move away from the bottom. */
    const gesture = (up: boolean) => {
      const now = performance.now();
      st.userUntil = now + GESTURE_MS;
      if (!up) return;
      st.holdUntil = now + HOLD_MS;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(pin, HOLD_MS + 20); // nothing moved after all: catch up
    };
    const onScroll = () => {
      const top = el.scrollTop;
      const moved = top - st.lastTop;
      st.lastTop = top;
      const now = performance.now();
      // Our own pin (no movement since it) or a layout shift: not the reader.
      if (moved === 0 || (!st.thumb && now >= st.userUntil)) return;
      st.userUntil = now + GESTURE_MS;
      const gap = el.scrollHeight - el.clientHeight - Math.max(0, top);
      if (moved < 0) {
        if (gap > 1) st.stick = false;
      } else if (gap < NEAR_PX) st.stick = true;
    };
    const onWheel = (e: WheelEvent) => gesture(e.deltaY < 0 && !e.ctrlKey && Math.abs(e.deltaY) >= Math.abs(e.deltaX));
    const onTouchMove = () => gesture(true);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
      gesture(UP_KEYS.has(e.key) || (e.key === " " && e.shiftKey));
    };
    // A mouse press on the scroller itself, not on a row, is on its scrollbar: hands off until release.
    const onPointerDown = (e: PointerEvent) => {
      st.thumb = e.target === el && e.pointerType !== "touch";
      gesture(st.thumb);
    };
    // Release. A later move with no button down also counts, in case the release was never delivered.
    const onPointerEnd = (e: PointerEvent) => {
      if (!st.thumb || (e.type === "pointermove" && e.buttons !== 0)) return;
      st.thumb = false;
      gesture(false);
      pin();
    };

    // Growth that is not a React update (fonts, images, wrapping, the composer resizing the
    // list) re-pins too. Rows are observed one by one: the list has no single content box.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(pin);
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.removedNodes) if (n instanceof Element) ro?.unobserve(n);
        for (const n of r.addedNodes) if (n instanceof Element) ro?.observe(n);
      }
    });
    if (ro) {
      ro.observe(el);
      for (const row of el.children) ro.observe(row);
      mo.observe(el, { childList: true });
    }

    const passive = { passive: true } as const;
    el.addEventListener("scroll", onScroll, passive);
    el.addEventListener("wheel", onWheel, passive);
    el.addEventListener("touchmove", onTouchMove, passive);
    el.addEventListener("pointerdown", onPointerDown, passive);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    window.addEventListener("pointermove", onPointerEnd, passive);
    return () => {
      clearTimeout(holdTimer);
      ro?.disconnect();
      mo.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("pointermove", onPointerEnd);
    };
  }, [listRef, pin]);

  return useCallback(() => {
    Object.assign(state.current, { stick: true, userUntil: 0, holdUntil: 0, thumb: false });
  }, []);
}
