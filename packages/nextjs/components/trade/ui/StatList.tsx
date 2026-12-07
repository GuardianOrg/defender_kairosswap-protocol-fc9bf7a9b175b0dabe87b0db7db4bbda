"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";

const EDGE = 12;
const GAP = 8;
/** Below this the bubble would slide under the sticky site header, so it opens downward instead. */
const TOP_CLEARANCE = 72;

export type StatTipProps = {
  /** The explanation. */
  tip: string;
  /** "label": the children are the trigger, a mono caps label with a dotted underline. "icon": a small teal ⓘ. */
  variant?: "label" | "icon";
  children?: ReactNode;
  /** Names an icon trigger: "More about <label>". */
  label?: string;
  className?: string;
};

const InfoGlyph = () => (
  <svg width="1em" height="1em" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6.6" stroke="currentColor" strokeWidth="1.3" />
    <path d="M8 7.2v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="8" cy="4.9" r="0.85" fill="currentColor" />
  </svg>
);

/**
 * A tooltip trigger in the scene's style (InfoTip's behaviour), for the fine print: a Space Mono label with a dotted
 * underline, or a teal ⓘ. A mouse hover shows the bubble, a tap or Enter toggles it, and an outside tap, Escape,
 * scroll or resize closes it. The bubble is portalled to the scene root, fixed and clamped inside the screen, so no
 * card's overflow can clip it. Screen readers read the text with the trigger.
 */
export const StatTip = ({ tip, variant = "label", children, label, className = "" }: StatTipProps) => {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const [host, setHost] = useState<Element | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    setHost(buttonRef.current?.closest(".trade-scene") ?? document.body);
    const button = buttonRef.current?.getBoundingClientRect();
    const bubble = bubbleRef.current?.getBoundingClientRect();
    if (!button || !bubble) return;
    const vw = document.documentElement.clientWidth;
    const centre = variant === "icon" ? button.left + button.width / 2 - bubble.width / 2 : button.left;
    const left = Math.max(EDGE, Math.min(centre, vw - EDGE - bubble.width));
    const above = button.top - GAP - bubble.height;
    setCoords({ left, top: above >= TOP_CLEARANCE ? above : button.bottom + GAP });
  }, [open, host, variant]);

  useEffect(() => {
    if (!open) return;
    const close = () => {
      setOpen(false);
      setPinned(false);
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (!target || target === document || target.contains(buttonRef.current)) close();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!buttonRef.current?.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", close);
    };
  }, [open]);

  const hover = (e: ReactPointerEvent, on: boolean) => {
    if (e.pointerType !== "mouse" || pinned) return;
    setOpen(on);
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`${variant === "label" ? "ts-tip-label" : "ts-tip-icon"} ${className}`}
        aria-expanded={open}
        // A click or tap pins the bubble open (or closes a pinned one); a hover alone shows it while the mouse stays.
        onClick={() => {
          setPinned(!pinned);
          setOpen(!pinned);
        }}
        onPointerEnter={e => hover(e, true)}
        onPointerLeave={e => hover(e, false)}
      >
        {variant === "label" ? children : <InfoGlyph />}
        {/* The tip as part of the button's name, so screen readers get it without the bubble. (No aria-describedby:
            React's useId ids are not hydration-stable under this app shell.) */}
        <span className="sr-only">{variant === "icon" ? `More about ${label ?? "this"}: ${tip}` : `. ${tip}`}</span>
      </button>
      {open &&
        host &&
        createPortal(
          <span
            ref={bubbleRef}
            aria-hidden="true"
            className="ts-tip"
            style={{ left: coords?.left ?? 0, top: coords?.top ?? 0, visibility: coords ? "visible" : "hidden" }}
          >
            {tip}
          </span>,
          host,
        )}
    </>
  );
};
