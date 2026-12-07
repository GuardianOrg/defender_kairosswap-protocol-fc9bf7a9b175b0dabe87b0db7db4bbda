"use client";

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeftIcon, ChevronRightIcon, QuestionMarkCircleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useOpenModalCount } from "~~/components/Modal";
import { useOnboardingTour } from "~~/hooks/useOnboardingTour";
import { registerGuide, registerGuideButton, useGuideState } from "~~/utils/onboarding/guideRegistry";
import { type OnboardingSeries, TOUR_ANCHOR_ATTR } from "~~/utils/onboarding/types";

/*
 * Onboarding tour runtime: spotlight + step card + help control (desktop pill / phone Guide button).
 *
 * Renders one `OnboardingSeries` against the current page. Each step looks up its anchor
 * (`[data-tour="<anchor>"]`), scrolls it into view, cuts a spotlight around it in a dimming
 * overlay and floats the step card beside it (desktop) or docks the card as a bottom sheet
 * (mobile). Steps with no anchor, or whose anchor is not on the page right now, render the card
 * centred with a plain dim — the series never breaks on page state it did not anticipate.
 *
 * Layering: the open tour is portaled to <body> and sits at z-[900], deliberately BELOW every
 * sheet and modal (BottomSheet's layer is z-[1000]; Modal.tsx's is higher still) so an Unknown
 * Market / Terms prompt always wins, and above the footer's fixed toolbar (z-10). The closed
 * help pill (z-40) is hidden outright while any sheet or modal holds the body scroll lock, so it
 * never floats undimmed over one. While a step is showing the page is fully
 * non-interactive: the dim blocks pointer input, <main> is made `inert` (so nothing underneath can
 * take focus or be operated from the keyboard), and Tab is trapped inside the dialog. The user
 * closes the tour (X, Escape, or Done) to act on what it pointed at. Only <main> is inerted — the
 * Terms modal and toasts mount outside it and stay operable; the page's own
 * Unknown Market modal mounts inside it, which is why the page holds auto-open until it has
 * cleared (see the market page).
 *
 * Suspension: whenever any Modal.tsx instance is open (Terms can open on its own when a wallet
 * reconnects without a current acceptance; Unknown Market
 * on the page), the tour yields completely — no overlay, no key handling, no inert — and resumes at the same step once
 * the modal closes. Without this the document-level Tab trap would pull focus out of a modal
 * stacked above the tour. It also holds the first-visit auto-open while a modal is showing.
 */

const LG_BREAKPOINT = 1024; // Tailwind `lg` — the market page goes two-column here.
const VIEWPORT_MARGIN = 16;
const ANCHOR_GAP = 12;
const SPOTLIGHT_PAD = 6;
const CARD_WIDTH = 360;
const MOBILE_SCROLL_OFFSET = 24;
/** Mobile: minimum gap between the anchor and the bottom sheet, and the tighter top offset used when an anchor cannot fit above the sheet. */
const MOBILE_SHEET_GAP = 8;
/** Mobile: gap between the sheet and its bottom inset (tab bar / home indicator). */
const MOBILE_SHEET_INSET = 8;
/** Below this viewport height (short phones, any phone in landscape) the mobile sheet goes compact. */
const COMPACT_SHEET_MAX_HEIGHT = 700;
/** Mobile: the sheet only flips to the top when that covers this much less of the anchor, so it does not flap mid-scroll. */
const SHEET_FLIP_HYSTERESIS = 24;
const RESCROLL_DEBOUNCE_MS = 150;
/** How long to keep looking for an anchor that is not in the DOM yet (a widget re-rendering after a tab switch). */
const ANCHOR_LOOKUP_ATTEMPTS = 20;
const ANCHOR_LOOKUP_INTERVAL_MS = 100;
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type Box = { top: number; left: number; width: number; height: number };
/** Mobile sheet: rendered height and the distance it keeps from the bottom edge (px). */
type SheetMetrics = { height: number; bottomInset: number };

const toBox = (r: DOMRect): Box => ({ top: r.top, left: r.left, width: r.width, height: r.height });

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Height of whatever is pinned to the top of the viewport — the sticky site header plus any
 * sticky banner stacked under it (geofence notice, share banner). Measured, not assumed, so the
 * tour scrolls anchors to just below them instead of underneath. Candidates are the `<header>` and
 * `<main>`'s preceding siblings, which is where the app mounts its banners.
 */
const getStickyTopInset = (): number => {
  const main = document.querySelector("main");
  const candidates: Element[] = [];
  const header = document.querySelector("header");
  if (header) candidates.push(header);
  for (let el = main?.previousElementSibling; el; el = el.previousElementSibling) candidates.push(el);
  // Full-height fixed layers (page decorations) are backgrounds, not bars — skip them.
  const maxBarHeight = window.innerHeight / 2;
  let inset = 0;
  for (const el of candidates) {
    const position = getComputedStyle(el).position;
    if (position !== "sticky" && position !== "fixed") continue;
    const rect = el.getBoundingClientRect();
    if (rect.height > 0 && rect.height < maxBarHeight && rect.top < inset + 1) inset = Math.max(inset, rect.bottom);
  }
  return inset;
};

/**
 * Resolves a CSS length in px. The bottom insets are calc()s over env(), which getPropertyValue
 * cannot resolve, so they are measured off a throwaway element.
 */
const measureCssLength = (length: string): number => {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;bottom:0;width:0;visibility:hidden;pointer-events:none";
  probe.style.height = length;
  document.body.appendChild(probe);
  const px = probe.offsetHeight;
  probe.remove();
  return px;
};

/** Window size, re-read on resize, rotation and visual-viewport changes (iOS toolbars). */
const useViewport = () => {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const read = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    read();
    window.addEventListener("resize", read);
    window.addEventListener("orientationchange", read);
    window.visualViewport?.addEventListener("resize", read);
    return () => {
      window.removeEventListener("resize", read);
      window.removeEventListener("orientationchange", read);
      window.visualViewport?.removeEventListener("resize", read);
    };
  }, []);
  return size;
};

/**
 * True while a sheet or modal holds the body scroll lock (BottomSheet and Modal.tsx both set
 * `overflow: hidden` on <body>). Covers every overlay without each one having to report in.
 */
const useBodyScrollLocked = () => {
  const [locked, setLocked] = useState(false);
  useEffect(() => {
    const read = () => setLocked(document.body.style.overflow === "hidden");
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, { attributes: true, attributeFilter: ["style"] });
    return () => observer.disconnect();
  }, []);
  return locked;
};

/** True while the page is scrolling, and for a beat after it settles. */
const SCROLL_IDLE_MS = 700;
const useIsScrolling = (enabled: boolean) => {
  const [scrolling, setScrolling] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      setScrolling(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setScrolling(false), SCROLL_IDLE_MS);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
    };
  }, [enabled]);
  return enabled && scrolling;
};

/**
 * Tracks the viewport box of a step's anchor element. Re-measures on scroll/resize and on the
 * element's own resize, so the spotlight follows the page while a smooth scroll settles or an
 * async widget grows. `null` while there is no anchor, or the anchor cannot be found.
 */
const useAnchorBox = (
  anchor: string | undefined,
  active: boolean,
  isMobile: boolean,
  /** Live size of the mobile bottom sheet, read when scrolling so the anchor lands above it. */
  sheetRef: React.RefObject<SheetMetrics>,
): Box | null => {
  const [box, setBox] = useState<Box | null>(null);

  useEffect(() => {
    if (!active || !anchor) {
      setBox(null);
      return;
    }

    let element: HTMLElement | null = null;
    let attempts = 0;
    let frame = 0;
    let lookupTimer: ReturnType<typeof setTimeout> | undefined;
    let observer: ResizeObserver | undefined;
    let rescrollTimer: ReturnType<typeof setTimeout> | undefined;
    let lastWidth = window.innerWidth;
    let cancelled = false;

    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!cancelled && element) setBox(toBox(element.getBoundingClientRect()));
      });
    };

    const scrollTo = (el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      const absTop = rect.top + window.scrollY;
      // Usable viewport starts below the sticky header/banners.
      const inset = getStickyTopInset();
      const usable = window.innerHeight - inset;
      let targetTop: number;
      if (isMobile) {
        // Mobile: pin it near the top of the band left between the header and the bottom sheet.
        // When it is taller than that band, pin it tight under the header and let the sheet
        // cover its bottom (the card flips to the top instead when that hides less of it).
        const { height, bottomInset } = sheetRef.current;
        const band = usable - height - bottomInset - MOBILE_SHEET_INSET - MOBILE_SHEET_GAP;
        const offset = rect.height + MOBILE_SCROLL_OFFSET <= band ? MOBILE_SCROLL_OFFSET : MOBILE_SHEET_GAP;
        targetTop = absTop - inset - offset;
      } else {
        // Desktop: centre the anchor in the usable area (or pin its top when it is taller than that).
        targetTop =
          rect.height > usable - 2 * VIEWPORT_MARGIN
            ? absTop - inset - MOBILE_SCROLL_OFFSET
            : absTop - inset - (usable - rect.height) / 2;
      }
      window.scrollTo({ top: Math.max(0, targetTop), behavior: prefersReducedMotion() ? "auto" : "smooth" });
    };

    // Rotating the phone (or resizing a window) moves the anchor; bring it back once the layout
    // and the sheet have settled. Height-only resizes are skipped: mobile browsers fire them as the
    // toolbar collapses, and re-scrolling then would fight the user.
    const onResize = () => {
      measure();
      if (window.innerWidth === lastWidth) return;
      lastWidth = window.innerWidth;
      if (rescrollTimer) clearTimeout(rescrollTimer);
      rescrollTimer = setTimeout(() => {
        if (!cancelled && element) scrollTo(element);
      }, RESCROLL_DEBOUNCE_MS);
    };

    const attach = (el: HTMLElement) => {
      element = el;
      scrollTo(el);
      measure();
      window.addEventListener("scroll", measure, true);
      window.addEventListener("resize", onResize);
      window.addEventListener("orientationchange", onResize);
      window.visualViewport?.addEventListener("resize", measure);
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(measure);
        observer.observe(el);
      }
    };

    const lookup = () => {
      if (cancelled) return;
      const el = document.querySelector<HTMLElement>(`[${TOUR_ANCHOR_ATTR}="${anchor}"]`);
      if (el) {
        attach(el);
        return;
      }
      attempts += 1;
      if (attempts < ANCHOR_LOOKUP_ATTEMPTS) lookupTimer = setTimeout(lookup, ANCHOR_LOOKUP_INTERVAL_MS);
      else setBox(null);
    };
    lookup();

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (lookupTimer) clearTimeout(lookupTimer);
      if (rescrollTimer) clearTimeout(rescrollTimer);
      observer?.disconnect();
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [anchor, active, isMobile, sheetRef]);

  return box;
};

/**
 * Spotlight rectangle around an anchor. On mobile it is clipped to the band between the sticky
 * header and the tab bar, so an anchor taller than the screen never lights up the app chrome
 * (the cut edge reads as "this continues") and the header and tab bar stay dimmed.
 */
const spotlightRect = (box: Box, clip: { top: number; bottom: number } | null) => {
  const top = box.top - SPOTLIGHT_PAD;
  const bottom = box.top + box.height + SPOTLIGHT_PAD;
  const clippedTop = clip ? Math.max(top, clip.top) : top;
  const clippedBottom = clip ? Math.min(bottom, clip.bottom) : bottom;
  return {
    top: clippedTop,
    left: box.left - SPOTLIGHT_PAD,
    width: box.width + 2 * SPOTLIGHT_PAD,
    height: Math.max(0, clippedBottom - clippedTop),
  };
};

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * Mobile sheet placement: docked at the bottom unless docking it under the sticky header would
 * hide clearly less of the anchor (an anchor the page cannot scroll any higher, near its end).
 */
const placeSheet = (box: Box | null, sheet: SheetMetrics, viewportHeight: number): React.CSSProperties => {
  const sheetHeight = sheet.height;
  if (!box || sheetHeight === 0) return {};
  const inset = getStickyTopInset();
  const visibleTop = Math.max(box.top, inset);
  const visibleBottom = Math.min(box.top + box.height, viewportHeight);
  const covered = (sheetTop: number) =>
    Math.max(0, Math.min(visibleBottom, sheetTop + sheetHeight) - Math.max(visibleTop, sheetTop));
  const topDock = inset + MOBILE_SHEET_GAP;
  const coveredAtBottom = covered(viewportHeight - sheet.bottomInset - MOBILE_SHEET_INSET - sheetHeight);
  const coveredAtTop = covered(topDock);
  return coveredAtTop + SHEET_FLIP_HYSTERESIS < coveredAtBottom ? { top: topDock, bottom: "auto" } : {};
};

/**
 * Desktop card placement. Narrow anchors (the order card's column) get the card beside them so
 * it never covers the rest of that column; wide anchors get it below, then above. Anything that
 * does not fit falls back to the centre of the viewport.
 */
const placeCard = (
  box: Box | null,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
): React.CSSProperties => {
  const center: React.CSSProperties = {
    top: Math.max(VIEWPORT_MARGIN, (viewport.height - card.height) / 2),
    left: Math.max(VIEWPORT_MARGIN, (viewport.width - card.width) / 2),
  };
  if (!box || card.height === 0) return center;

  const maxLeft = viewport.width - card.width - VIEWPORT_MARGIN;
  const maxTop = viewport.height - card.height - VIEWPORT_MARGIN;
  const pad = SPOTLIGHT_PAD + ANCHOR_GAP;

  const fitsBelow = box.top + box.height + pad + card.height <= viewport.height - VIEWPORT_MARGIN;
  const fitsAbove = box.top - pad - card.height >= VIEWPORT_MARGIN;
  const fitsLeft = box.left - pad - card.width >= VIEWPORT_MARGIN;
  const fitsRight = box.left + box.width + pad + card.width <= viewport.width - VIEWPORT_MARGIN;

  const narrow = box.width < viewport.width / 2;
  const anchorIsRightSide = box.left + box.width / 2 > viewport.width / 2;
  const sideTop = clamp(box.top, VIEWPORT_MARGIN, maxTop);

  if (narrow && anchorIsRightSide && fitsLeft) return { top: sideTop, left: box.left - pad - card.width };
  if (narrow && !anchorIsRightSide && fitsRight) return { top: sideTop, left: box.left + box.width + pad };
  if (fitsBelow) return { top: box.top + box.height + pad, left: clamp(box.left, VIEWPORT_MARGIN, maxLeft) };
  if (fitsAbove) return { top: box.top - pad - card.height, left: clamp(box.left, VIEWPORT_MARGIN, maxLeft) };
  if (fitsLeft) return { top: sideTop, left: box.left - pad - card.width };
  if (fitsRight) return { top: sideTop, left: box.left + box.width + pad };
  // Nothing fits cleanly (a wide anchor centred in a short viewport): take the roomier of above /
  // below and clamp to the viewport, so any overlap is a few pixels at the anchor's edge rather
  // than the card landing dead-centre on top of what it is describing.
  const roomAbove = box.top;
  const roomBelow = viewport.height - (box.top + box.height);
  const left = clamp(box.left, VIEWPORT_MARGIN, maxLeft);
  return roomBelow >= roomAbove
    ? { top: clamp(box.top + box.height + pad, VIEWPORT_MARGIN, maxTop), left }
    : { top: clamp(box.top - pad - card.height, VIEWPORT_MARGIN, maxTop), left };
};

interface OnboardingTourProps {
  series: OnboardingSeries;
  /** Gate for the first-visit auto-open (see useOnboardingTour). */
  autoOpen?: boolean;
  /**
   * Runs whenever the tour opens (auto or from the help control), before the first step renders. Use it
   * to put the page into the state the series assumes — e.g. switch to the Buy view.
   */
  onOpen?: () => void;
  /** Label on the help pill / Guide button. Defaults to the series name. */
  pillLabel?: string;
}

/**
 * Mount once per page, inside the page's main (loaded) render so it never auto-opens over a
 * skeleton. Owns its open/step state; the page only supplies the series and page-state hooks.
 */
export const OnboardingTour: React.FC<OnboardingTourProps> = ({ series, autoOpen = true, onOpen, pillLabel }) => {
  const suspended = useOpenModalCount() > 0;
  const tour = useOnboardingTour(series, { autoOpen: autoOpen && !suspended });
  const { isOpen, step, stepIndex, stepCount, isFirst, isLast, close, next, previous } = tour;
  // The tour is showing: open and not yielding to a required modal.
  const active = isOpen && !suspended;

  // Expose `open` to an in-flow <OnboardingGuideButton> placed elsewhere on the page.
  const label = pillLabel ?? series.name;
  const openTour = tour.open;
  useEffect(() => registerGuide({ label, open: openTour }), [label, openTour]);
  const guide = useGuideState();
  const scrollLocked = useBodyScrollLocked();

  const viewport = useViewport();
  const isMobile = viewport.width > 0 && viewport.width < LG_BREAKPOINT;
  // Short phones: a compact sheet, so the anchor keeps most of the screen. A phone in landscape
  // has no height to share at all, so the card becomes a side panel on the right under the
  // header, and anchors scroll to the top of the full height beside it.
  const compactSheet = isMobile && viewport.height < COMPACT_SHEET_MAX_HEIGHT;
  const sidePanel = compactSheet && viewport.width > viewport.height;
  const sheetSize = sidePanel
    ? "right-[max(1rem,env(safe-area-inset-right))] w-[22rem] max-w-[calc(50vw-1rem)] gap-2 p-4"
    : `inset-x-4 mx-auto max-w-md ${compactSheet ? "max-h-[42dvh] gap-2 p-4" : "max-h-[70dvh] gap-3 p-5"}`;
  // The sheet normally clears the tab bar (--app-bottom-inset). On short screens every 56px of
  // spotlight counts, so it docks over the tab bar instead: the tour's dim already covers the bar
  // and takes its taps, the way an iOS sheet presents over a tab bar.
  const sheetBottom = compactSheet ? "env(safe-area-inset-bottom)" : "var(--app-bottom-inset, 0px)";
  // Mirrors the measured sheet for the anchor scroll (a ref, so a re-measure does not re-scroll).
  const sheetRef = useRef<SheetMetrics>({ height: 0, bottomInset: 0 });
  const anchorBox = useAnchorBox(step?.anchor, active, isMobile, sheetRef);

  // The open tour renders through a portal into <body>; that needs the DOM, so wait for mount.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // The page-state hook runs on every open, including the automatic first-visit one. Latest
  // callback via ref so a page that passes an inline arrow does not retrigger the effect.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  useEffect(() => {
    if (isOpen) onOpenRef.current?.();
  }, [isOpen]);

  // Card size for placement. Measured (not assumed) so long steps push the card above instead of
  // off the bottom of the viewport.
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardSize, setCardSize] = useState({ width: CARD_WIDTH, height: 0, bottomInset: 0, chromeBottom: 0 });
  useLayoutEffect(() => {
    if (!active || !cardRef.current) return;
    const el = cardRef.current;
    const read = () => {
      // The side panel takes nothing off the anchor's height.
      sheetRef.current = { height: sidePanel ? 0 : el.offsetHeight, bottomInset: measureCssLength(sheetBottom) };
      setCardSize({
        width: el.offsetWidth,
        ...sheetRef.current,
        chromeBottom: measureCssLength("var(--app-bottom-inset, 0px)"),
      });
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, stepIndex, sheetSize, sheetBottom, sidePanel, viewport.width, viewport.height]);

  // Modal semantics while open: <main> goes inert so the obscured page can neither take focus nor
  // be operated from the keyboard (aria-modal alone only advises assistive tech). Focus returns to
  // where it was on close — or to the visible help control (desktop pill / phone Guide button)
  // when there is nothing sensible to return to (the auto-open case, where nothing was focused).
  const pillRef = useRef<HTMLButtonElement>(null);
  const guideButtonRef = useRef<HTMLElement | null>(null);
  guideButtonRef.current = guide.buttonEl;
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (active) {
      // Capture the element to return to once per open session, not again on a resume.
      if (!wasOpenRef.current) {
        wasOpenRef.current = true;
        restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      const main = document.querySelector("main");
      main?.setAttribute("inert", "");
      return () => main?.removeAttribute("inert");
    }
    // Suspended (a modal took over): keep the session, touch nothing — the modal owns focus.
    if (isOpen) return;
    // Open → closed transition: the pill has just rendered in the tour's place.
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const target = restoreFocusRef.current;
    if (target && target.isConnected && target !== document.body) target.focus({ preventScroll: true });
    else if (pillRef.current?.offsetParent) pillRef.current.focus({ preventScroll: true });
    else guideButtonRef.current?.focus({ preventScroll: true });
  }, [active, isOpen]);

  // Keyboard: Escape closes, arrows step, Tab cycles within the dialog. Focus moves to the card on
  // each step so screen readers announce it and the keys land on the dialog rather than the page.
  useEffect(() => {
    if (!active) return;
    cardRef.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
      } else if (event.key === "ArrowRight") {
        next();
      } else if (event.key === "ArrowLeft") {
        previous();
      } else if (event.key === "Tab") {
        const card = cardRef.current;
        if (!card) return;
        const focusable = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        const inside = active instanceof HTMLElement && card.contains(active);
        if (event.shiftKey && (!inside || active === first || active === card)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (!inside || active === last)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, stepIndex, close, next, previous]);

  const handleNext = useCallback(() => {
    if (isLast) close();
    else next();
  }, [isLast, close, next]);

  // A required modal is showing: render nothing (the pill would sit behind its backdrop anyway).
  if (suspended) return null;
  if (!isOpen || !step || !mounted) {
    // Hidden while any sheet or modal is up, so it never floats over (or undimmed beside) one.
    if (scrollLocked) return null;
    return <OnboardingHelpPill ref={pillRef} label={label} onClick={tour.open} inFlowOnPhones={guide.buttons > 0} />;
  }

  const titleId = `onboarding-${series.id}-title`;
  const sheetBottomOffset = `calc(${sheetBottom} + ${MOBILE_SHEET_INSET}px)`;
  const panelTop = sidePanel ? getStickyTopInset() + MOBILE_SHEET_GAP : 0;
  const cardStyle: React.CSSProperties = sidePanel
    ? { top: panelTop, maxHeight: `calc(100dvh - ${panelTop}px - ${sheetBottomOffset})` }
    : isMobile
      ? { bottom: sheetBottomOffset, ...placeSheet(anchorBox, cardSize, viewport.height) }
      : {
          width: CARD_WIDTH,
          maxWidth: `calc(100vw - ${2 * VIEWPORT_MARGIN}px)`,
          ...placeCard(anchorBox, cardSize, viewport),
        };

  return createPortal(
    <div className="fixed inset-0 z-[900]" data-onboarding-tour={series.id}>
      {/* Click shield + dim. The spotlight cuts its hole with an oversized box-shadow (there is no
          other way to punch a hole through a single overlay element), so the dim IS the shadow when
          an anchor is on screen, and a plain full-screen dim otherwise. The shield underneath is
          transparent and only exists to keep page interaction off while a step is showing. */}
      <div className="absolute inset-0" aria-hidden="true" />
      {anchorBox ? (
        <div
          // A border rather than a Tailwind ring: ring-* is itself a box-shadow, and the inline dim
          // shadow below would override it.
          className="fixed rounded-2xl border-2 border-primary pointer-events-none transition-all duration-300 ease-out motion-reduce:transition-none"
          style={{
            ...spotlightRect(
              anchorBox,
              isMobile ? { top: getStickyTopInset(), bottom: viewport.height - cardSize.chromeBottom } : null,
            ),
            boxShadow: "0 0 0 200vmax rgba(0, 0, 0, 0.6)",
          }}
          aria-hidden="true"
        />
      ) : (
        <div className="absolute inset-0 bg-black/60" aria-hidden="true" />
      )}

      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        // Mobile: a compact iOS sheet docked at the bottom (see sheetBottom) or a side panel in
        // landscape, capped at a card-like width (the sheet is centred by mx-auto with both insets
        // set), in dvh so it tracks the visible viewport as mobile toolbars come and go.
        // `bottom-sheet` lifts it onto the elevated surface in dark mode, like BottomSheet. The
        // sheet takes focus programmatically for screen readers; it is not a control, so it keeps
        // its elevation instead of aurora's focus ring.
        className={`fixed bg-base-100 border border-base-300 shadow-2xl outline-none flex flex-col ${
          isMobile ? `bottom-sheet rounded-[20px] focus-visible:shadow-2xl! ${sheetSize}` : "rounded-2xl gap-3 p-5"
        }`}
        style={cardStyle}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs uppercase tracking-wide text-base-content/60">
              {series.name}
              {!isMobile && ` · ${stepIndex + 1} / ${stepCount}`}
            </div>
            <h3
              id={titleId}
              className={`font-semibold leading-snug mt-1 ${isMobile ? "bottom-sheet__title mb-0 text-[17px]" : "text-lg"}`}
            >
              {step.title}
            </h3>
          </div>
          {isMobile ? (
            // A 44pt hit area around a small visual circle, pulled into the corner so the title
            // keeps its width. Plain button: .btn sizing rules in globals.css squash tiny icon buttons.
            <button
              type="button"
              className="-mr-3 -mt-3 grid h-11 w-11 shrink-0 place-items-center rounded-full text-base-content/60 outline-none focus-visible:ring-2 focus-visible:ring-primary [&:active>span]:bg-base-content/15"
              onClick={close}
              aria-label="Close guide"
            >
              <span className="grid h-7 w-7 place-items-center rounded-full bg-base-content/[0.07] transition-colors">
                <XMarkIcon className="h-4 w-4" strokeWidth={2.25} />
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-circle btn-xs shrink-0"
              onClick={close}
              aria-label="Close guide"
            >
              <XMarkIcon className="h-4 w-4" />
            </button>
          )}
        </div>

        <div
          className={`text-base-content/80 overflow-y-auto overscroll-contain min-h-0 ${
            isMobile ? "flex flex-col gap-2 text-[15px] leading-relaxed [&>p]:my-0" : "space-y-2 text-sm"
          }`}
        >
          {step.body.map((paragraph, i) => (
            <p key={i}>{paragraph}</p>
          ))}
        </div>

        <div className="flex items-center justify-between gap-2 pt-1 min-w-0">
          {isMobile && isFirst ? null : (
            // Mobile drops the dead Back on step 1 so the first CTA has the row's width.
            <button
              type="button"
              className={`btn btn-ghost gap-1 shrink-0 ${isMobile ? "btn-md h-11 min-h-11 -ml-2 px-3" : "btn-sm"}`}
              onClick={previous}
              disabled={isFirst}
              aria-label="Previous step"
            >
              <ChevronLeftIcon className="h-4 w-4" />
              Back
            </button>
          )}
          {isMobile ? (
            <span className="text-[13px] font-medium tabular-nums text-base-content/60 whitespace-nowrap">
              {stepIndex + 1} of {stepCount}
            </span>
          ) : (
            <div className="flex items-center gap-1" aria-hidden="true">
              {series.steps.map((s, i) => (
                <span
                  key={s.id}
                  className={`inline-block h-1.5 w-1.5 rounded-full ${i === stepIndex ? "bg-primary" : "bg-base-content/20"}`}
                />
              ))}
            </div>
          )}
          <button
            type="button"
            className={`btn btn-primary gap-1 shrink-0 ${isMobile ? "btn-md h-11 min-h-11 px-5" : "btn-sm"}`}
            onClick={handleNext}
            aria-label={isLast ? "Finish guide" : "Next step"}
          >
            {step.nextLabel ?? (isLast ? "Done" : "Next")}
            {!isLast && <ChevronRightIcon className="h-4 w-4" />}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
};

/**
 * Help pill, shown whenever the tour is closed — after the first view, after an X, and on every
 * later visit — so the guide is always one tap away. Desktop: a labelled pill bottom-centre, clear
 * of the footer's fixed toolbar in the two corners.
 *
 * Below lg the page is expected to place an in-flow <OnboardingGuideButton> instead; the pill then
 * renders nothing there, since anything floating would cover live content and the page's sticky
 * bottom action bar. Without one it falls back to a 44pt icon button bottom-left above the tab bar
 * that gets out of the way (fades and stops taking taps) while the page scrolls.
 */
export const OnboardingHelpPill = React.forwardRef<
  HTMLButtonElement,
  { label: string; onClick: () => void; inFlowOnPhones?: boolean }
>(function OnboardingHelpPill({ label, onClick, inFlowOnPhones = false }, ref) {
  const scrolling = useIsScrolling(!inFlowOnPhones);
  return (
    <div
      className={`fixed bottom-[calc(var(--app-bottom-inset)+12px)] left-[max(1rem,env(safe-area-inset-left))] z-40 pointer-events-none transition-opacity duration-200 motion-reduce:transition-none lg:bottom-4 lg:left-0 lg:right-0 lg:flex lg:justify-center ${
        inFlowOnPhones ? "max-lg:hidden" : scrolling ? "max-lg:opacity-0" : ""
      }`}
    >
      <button
        ref={ref}
        type="button"
        className={`btn btn-primary btn-sm rounded-full shadow-lg gap-1.5 pointer-events-auto normal-case max-lg:h-11 max-lg:w-11 max-lg:rounded-full! max-lg:p-0! ${
          scrolling ? "max-lg:pointer-events-none" : ""
        }`}
        onClick={onClick}
      >
        <QuestionMarkCircleIcon className="h-5 w-5 lg:h-4 lg:w-4" />
        <span className="sr-only lg:not-sr-only">{label}</span>
      </button>
    </div>
  );
});

/**
 * In-flow "Guide" button for phones and tablets (hidden at lg+, where the bottom-centre pill
 * stays). Opens whichever tour the page has mounted; renders nothing when there is none. Place it
 * in the page's top bar, e.g. opposite "Back to Markets". Pass layout classes via `className`.
 */
export const OnboardingGuideButton = ({ className = "" }: { className?: string }) => {
  const { handle } = useGuideState();
  // React 19 callback ref with cleanup: counts this button in while it is mounted.
  const register = useCallback((el: HTMLButtonElement | null) => (el ? registerGuideButton(el) : undefined), []);
  if (!handle) return null;
  return (
    <button
      ref={register}
      type="button"
      onClick={handle.open}
      aria-label={`Guide: ${handle.label}`}
      // 32px capsule with its hit area stretched to 44pt by the ::after, so it fits a btn-sm row.
      className={`relative inline-flex h-8 items-center gap-1 rounded-full bg-primary/10 px-3 text-[13px] font-semibold text-primary outline-none transition-colors after:absolute after:-inset-1.5 after:content-[''] hover:bg-primary/15 active:bg-primary/20 focus-visible:ring-2 focus-visible:ring-primary lg:hidden ${className}`}
    >
      <QuestionMarkCircleIcon className="h-[18px] w-[18px]" strokeWidth={2} aria-hidden="true" />
      Guide
    </button>
  );
};

export default OnboardingTour;
