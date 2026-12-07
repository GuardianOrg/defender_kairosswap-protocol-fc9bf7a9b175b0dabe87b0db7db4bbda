"use client";

import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { InformationCircleIcon } from "@heroicons/react/24/outline";

/** Minimum gap between a tapped-open bubble and the screen edge. */
const EDGE = 12;
/** Gap between the bubble and the ⓘ. */
const GAP = 8;
/** Below this the bubble would slide under the sticky header, so it opens downward instead. */
const TOP_CLEARANCE = 72;

/**
 * Help "ⓘ" marker with a tooltip bubble. Replaces the copy-pasted
 * group-hover markup scattered across widgets.
 *
 * A mouse hover shows the bubble; a tap or click pins it open. Either way it
 * portals to <body> so no card's overflow (aurora cards clip theirs) or
 * stacking context can cut it off, is clamped inside the screen edges, flips
 * below the ⓘ when there is no room under the header, and closes on an
 * outside tap, Escape, scroll or resize. Only a mouse hovers: a phone reads
 * the bubble by tapping.
 *
 * @param width    Tailwind width class(es) for the bubble. Defaults to
 *                 content-sized, capped at 16rem.
 * @param position "above" (default) or "below" the ⓘ; "above" still opens below
 *                 when there is no room under the header.
 * @param align    Horizontal growth relative to the ⓘ: "center" (default),
 *                 "left" (bubble grows rightward), or "right" (bubble grows
 *                 leftward), then clamped inside the screen edges.
 * @param label    What the ⓘ explains (e.g. "Fixed rate"). Names the button "More info about
 *                 <label>" so a screen-reader user can tell the markers apart; defaults to "More info".
 */
export const InfoTip = ({
  children,
  width = "w-max max-w-[16rem]",
  position = "above",
  align = "center",
  label,
}: {
  children: ReactNode;
  width?: string;
  position?: "above" | "below";
  align?: "center" | "left" | "right";
  label?: string;
}) => {
  // Pinned by a tap or click, or showing while a mouse hovers.
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const shown = open || hovered;
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);

  // Place the bubble once it has rendered (hidden) and can be measured.
  useLayoutEffect(() => {
    if (!shown) {
      setCoords(null);
      return;
    }
    const button = buttonRef.current?.getBoundingClientRect();
    const bubble = bubbleRef.current?.getBoundingClientRect();
    if (!button || !bubble) return;
    const vw = document.documentElement.clientWidth;
    const preferredLeft =
      align === "center"
        ? button.left + button.width / 2 - bubble.width / 2
        : align === "left"
          ? button.left
          : button.right - bubble.width;
    const left = Math.max(EDGE, Math.min(preferredLeft, vw - EDGE - bubble.width));
    const above = button.top - GAP - bubble.height;
    const top = position === "above" && above >= TOP_CLEARANCE ? above : button.bottom + GAP;
    setCoords({ left, top });
  }, [shown, align, position]);

  useEffect(() => {
    if (!shown) return;
    const close = () => {
      setOpen(false);
      setHovered(false);
    };
    // Only scrolling that moves the ⓘ (the page or a container around it) detaches the popover;
    // unrelated scrollers elsewhere on the page (marquees, other tables) leave it open.
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (!target || target === document || target.contains(buttonRef.current)) close();
    };
    const onPointerDown = (e: PointerEvent) => {
      // The ⓘ toggles itself through its own click handler.
      if (!buttonRef.current?.contains(e.target as Node)) close();
    };
    // Capture phase + stopPropagation: Escape closes only this tip, not the sheet/modal it sits in
    // (their document listeners would otherwise see the same keypress).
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
  }, [shown]);

  // whitespace-normal / normal-case / tracking-normal / text-left / font-normal reset
  // styling inherited from the host label (e.g. DaisyUI's .stat-title sets nowrap +
  // uppercase, which would render the bubble as one clipped uppercase line).
  const bubbleText = `px-2 py-1 text-xs whitespace-normal normal-case tracking-normal text-left font-normal text-neutral-content bg-neutral rounded ${width}`;

  return (
    <span
      className="relative ml-1"
      onPointerEnter={e => e.pointerType === "mouse" && setHovered(true)}
      onPointerLeave={e => e.pointerType === "mouse" && setHovered(false)}
    >
      {/* The after: pseudo-element widens the hit area without moving layout: to ~27px around the
          11px glyph at lg+, and to 44px around the 18px outline icon phones and tablets get. */}
      <button
        ref={buttonRef}
        type="button"
        aria-label={label ? `More info about ${label}` : "More info"}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="after:absolute max-lg:after:-inset-[13px] lg:after:-inset-2 after:content-[''] cursor-help p-0 border-0 bg-transparent font-normal text-[11px] leading-none max-lg:inline-flex align-middle relative -top-px text-base-content/60 hover:text-base-content/40 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded-sm max-lg:rounded-full"
      >
        <InformationCircleIcon aria-hidden="true" className="h-[18px] w-[18px] lg:hidden" />
        <span aria-hidden="true" className="max-lg:hidden">
          ⓘ
        </span>
      </button>
      {/* The bubble is aria-hidden, which drops it from the accessibility tree; this copy keeps
          the text available to screen readers. */}
      <span className="sr-only">{children}</span>
      {shown &&
        createPortal(
          <div
            ref={bubbleRef}
            aria-hidden="true"
            className={`fixed z-[10001] shadow-lg pointer-events-none ${bubbleText}`}
            style={{ left: coords?.left ?? 0, top: coords?.top ?? 0, visibility: coords ? "visible" : "hidden" }}
          >
            {children}
          </div>,
          document.body,
        )}
    </span>
  );
};

export default InfoTip;
