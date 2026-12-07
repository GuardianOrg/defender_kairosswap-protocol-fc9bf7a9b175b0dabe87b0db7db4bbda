"use client";

import { ReactNode, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { XMarkIcon } from "@heroicons/react/24/outline";

/** iOS sheet timing (UIKit's default presentation spring approximated as a cubic bezier). */
const SHEET_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const SHEET_MS = 420;
/** Drag distance (fraction of sheet height) or flick velocity (px/ms) that dismisses on release. */
const DISMISS_FRACTION = 0.3;
const DISMISS_VELOCITY = 0.55;

/**
 * Open sheets, oldest first. Only the topmost handles Escape/Tab, so stacked sheets close one at a
 * time (every sheet listens on document, where stopPropagation can't stop the others).
 */
const openSheets: symbol[] = [];
/**
 * The body's overflow before the first open sheet locked it, put back when the last one closes. Saved once, not per
 * sheet: stacked sheets can unmount in one update (a confirmation inside a sheet that closes with it), parent's
 * cleanup first, and a per-sheet restore would then leave the inner one's "hidden" behind.
 */
let bodyOverflow = "";
const sheetListeners = new Set<() => void>();
const notifySheets = () => sheetListeners.forEach(fn => fn());
const subscribeSheets = (onChange: () => void) => {
  sheetListeners.add(onChange);
  return () => {
    sheetListeners.delete(onChange);
  };
};

/** Live count of open sheets (every BottomSheet, and Modal below lg); 0 during SSR. */
export const useOpenSheetCount = (): number =>
  useSyncExternalStore(
    subscribeSheets,
    () => openSheets.length,
    () => 0,
  );

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  /** Visible title in the sheet header; also labels the dialog. Omit for a header-less sheet. */
  title?: ReactNode;
  /** Accessible name when there is no visible title. */
  ariaLabel?: string;
  /** Id of the element that describes the dialog (aria-describedby). */
  ariaDescribedBy?: string;
  /**
   * "auto" (default): the sheet is as tall as its content, up to the top safe area.
   * "full": the sheet always takes the full height below the status bar, like a pushed iOS modal.
   * "adaptive": "full" on a phone under 680px tall, "auto" on a taller one (where full height would leave a gap).
   */
  size?: "auto" | "full" | "adaptive";
  /** Width of the centred dialog it becomes at lg+ (Tailwind max-w-* class). */
  desktopMaxWidth?: string;
  /** Extra classes for the scrollable content area (padding, alignment). */
  contentClassName?: string;
  /** Sticky footer (e.g. primary actions) pinned above the home indicator. */
  footer?: ReactNode;
  /** Set false for flows the user must not dismiss by swipe/backdrop (e.g. a pending tx). */
  dismissible?: boolean;
  /** Hide the close (X) button; the grabber, backdrop and Escape still dismiss. */
  hideCloseButton?: boolean;
}

/**
 * Native-feeling modal presentation.
 *
 * Below lg it is an iOS-style bottom sheet: slides up on the system sheet curve, has a grabber,
 * dims the page, and can be dragged down by its grabber/header and dismissed by distance or flick
 * velocity. (Drags that start in the scrollable content stay scrolls: on touch the browser owns
 * those gestures and cancels pointer events, so a content drag could never be reliable.) It clears the home indicator
 * and never grows under the status bar.
 * From lg up it is a centred dialog with the same content, so desktop keeps a conventional modal.
 *
 * Accessibility: role="dialog" + aria-modal, labelled by the title, Escape closes, focus moves into
 * the sheet on open, is trapped while open, and returns to the opener on close. Page scroll is
 * locked while open. prefers-reduced-motion drops the slide for a fade.
 */
export const BottomSheet = ({
  open,
  onClose,
  children,
  title,
  ariaLabel,
  ariaDescribedBy,
  size = "auto",
  desktopMaxWidth = "lg:max-w-md",
  contentClassName = "",
  footer,
  dismissible = true,
  hideCloseButton = false,
}: BottomSheetProps) => {
  const titleId = useId();
  // `mounted` keeps the sheet in the DOM through its exit animation; `shown` drives the transition.
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startY: number; lastY: number; lastT: number; velocity: number } | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // Refs keep requestClose stable, so toggling `dismissible` mid-flow (e.g. while a tx is pending)
  // does not re-run the open effect below and bounce focus/scroll lock.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;

  const requestClose = useCallback(() => {
    if (dismissibleRef.current) onCloseRef.current();
  }, []);

  // Mount → next frame show (so the enter transition runs); close → hide, unmount after the exit.
  useEffect(() => {
    if (open) {
      setMounted(true);
      setDragY(0);
      const raf = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
      return () => cancelAnimationFrame(raf);
    }
    setShown(false);
    const t = setTimeout(() => setMounted(false), SHEET_MS);
    return () => clearTimeout(t);
  }, [open]);

  // Scroll lock, Escape, focus management while open.
  useEffect(() => {
    if (!open) return;
    const sheetToken = Symbol("sheet");
    openSheets.push(sheetToken);
    notifySheets();
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    if (openSheets.length === 1) bodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // Respect a field that autofocused itself (so the phone keyboard opens); otherwise focus the
    // dialog itself — screen readers announce it, and no focus ring lands on the close button.
    const focusTimer = setTimeout(() => {
      const sheet = sheetRef.current;
      if (sheet && !sheet.contains(document.activeElement)) sheet.focus({ preventScroll: true });
    }, 50);
    const onKeyDown = (e: KeyboardEvent) => {
      if (openSheets[openSheets.length - 1] !== sheetToken) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        requestClose();
        return;
      }
      if (e.key !== "Tab" || !sheetRef.current) return;
      const items = Array.from(sheetRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        el => el.offsetParent !== null,
      );
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      // Focus starts on the sheet itself (or may sit outside it): wrap from there too, or the first Shift+Tab
      // would escape to the page behind. Focus on any other element inside the sheet moves natively.
      const active = document.activeElement;
      if (active === sheetRef.current || !sheetRef.current.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      openSheets.splice(openSheets.indexOf(sheetToken), 1);
      notifySheets();
      clearTimeout(focusTimer);
      document.body.style.overflow = openSheets.length === 0 ? bodyOverflow : "hidden";
      document.removeEventListener("keydown", onKeyDown);
      restoreFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [open, requestClose]);

  // ---- drag to dismiss (touch/pen/mouse; only meaningful below lg where the sheet is at the bottom) ----
  const isSheetLayout = () => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches;

  const onPointerDown = (e: React.PointerEvent) => {
    if (!dismissible || !isSheetLayout() || (e.pointerType === "mouse" && e.button !== 0)) return;
    if ((e.target as HTMLElement).closest("button,a")) return; // let the close button tap through
    drag.current = { startY: e.clientY, lastY: e.clientY, lastT: e.timeStamp, velocity: 0 };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dy = e.clientY - d.startY;
    if (!dragging) {
      if (Math.abs(dy) < 6) return; // ignore jitter so taps stay taps
      setDragging(true);
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    }
    const dt = Math.max(1, e.timeStamp - d.lastT);
    d.velocity = (e.clientY - d.lastY) / dt;
    d.lastY = e.clientY;
    d.lastT = e.timeStamp;
    // Resist upward pull like a rubber band; follow the finger downward.
    setDragY(dy > 0 ? dy : dy / 6);
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!dragging) return;
    setDragging(false);
    const height = sheetRef.current?.offsetHeight ?? 1;
    if (d && (dragY > height * DISMISS_FRACTION || d.velocity > DISMISS_VELOCITY)) {
      requestClose();
    } else {
      setDragY(0);
    }
  };

  if (!mounted || typeof document === "undefined") return null;

  const translate = shown ? `translate3d(0, ${Math.max(dragY, -24)}px, 0)` : "translate3d(0, 100%, 0)";
  const heightClass =
    size === "full"
      ? "h-[calc(100dvh-max(12px,env(safe-area-inset-top)))] lg:h-auto"
      : size === "adaptive"
        ? // Full height on a phone under 680px tall, where the content uses it; as tall as its content above that, where
          // a full-height sheet would leave an awkward gap (the content spaces itself for each: PredictOrder's spacers).
          "max-h-[calc(100dvh-max(12px,env(safe-area-inset-top)))] [@media(max-height:679px)]:h-[calc(100dvh-max(12px,env(safe-area-inset-top)))] lg:h-auto"
        : "max-h-[calc(100dvh-max(12px,env(safe-area-inset-top)))]";

  return createPortal(
    // While closing, the sheet is still on screen for its exit animation but must not take taps
    // (e.g. a stray tap on a primary action after Cancel).
    <div
      className={`fixed inset-0 z-[1000] flex items-end justify-center lg:items-center lg:p-6 ${open ? "" : "pointer-events-none"}`}
    >
      {/* Backdrop: fades with the sheet; tapping it dismisses. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-black/45 motion-reduce:transition-none"
        style={{
          opacity: shown ? Math.max(0, 1 - dragY / 600) : 0,
          transition: dragging ? "none" : `opacity ${SHEET_MS}ms ${SHEET_EASE}`,
        }}
        onClick={requestClose}
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : ariaLabel}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        className={`bottom-sheet relative flex w-full flex-col overflow-hidden bg-base-100 text-base-content shadow-2xl outline-none rounded-t-[20px] lg:rounded-[20px] lg:w-full ${desktopMaxWidth} ${heightClass} lg:max-h-[calc(100dvh-3rem)] motion-reduce:transform-none!`}
        style={{
          transform: translate,
          transition: dragging ? "none" : `transform ${SHEET_MS}ms ${SHEET_EASE}, opacity ${SHEET_MS}ms ${SHEET_EASE}`,
          opacity: shown ? 1 : 0,
        }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {/* Grabber + header are the primary drag handle. */}
        <div className="shrink-0 touch-none select-none lg:touch-auto" onPointerDown={onPointerDown}>
          <div className="flex justify-center pt-2 pb-1 lg:hidden" aria-hidden="true">
            <span className="h-[5px] w-9 rounded-full bg-base-content/25" />
          </div>
          {(title || !hideCloseButton) && (
            <div className="flex min-h-11 items-center gap-2 px-4 pb-1 lg:px-6 lg:pt-4">
              {title ? (
                <h2
                  id={titleId}
                  className="bottom-sheet__title min-w-0 flex-1 text-[17px] font-semibold leading-snug lg:text-lg"
                >
                  {title}
                </h2>
              ) : (
                <span className="flex-1" />
              )}
              {!hideCloseButton && dismissible && (
                <button
                  type="button"
                  onClick={requestClose}
                  aria-label="Close"
                  className="relative grid h-9 w-9 shrink-0 place-items-center rounded-full after:absolute after:-inset-1 after:content-[''] bg-base-content/8 text-base-content/70 transition-colors hover:bg-base-content/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary active:bg-base-content/20"
                >
                  <XMarkIcon className="h-5 w-5" strokeWidth={2.2} />
                </button>
              )}
            </div>
          )}
        </div>

        <div
          className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 lg:px-6 lg:pb-6 ${footer ? "pb-4" : "pb-[max(1rem,env(safe-area-inset-bottom))]"} ${contentClassName}`}
        >
          {children}
        </div>

        {footer && (
          <div className="shrink-0 border-t border-base-content/10 bg-inherit px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] lg:px-6 lg:pb-5">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default BottomSheet;
