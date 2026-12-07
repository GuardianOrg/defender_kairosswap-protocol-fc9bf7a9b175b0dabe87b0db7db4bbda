"use client";

import { useEffect } from "react";
import Lenis from "lenis";

/**
 * Same-page hash target of a click, or null when the browser (or next/link) should handle it: modified or
 * non-primary clicks, new-tab or download links, other pages, and hashes with no matching element.
 * Lenis's own `anchors` option is not used: it scrolls for ANY href containing "#", including links to
 * another page such as the homepage's links to /learn#fixed-rates, and never updates the URL.
 */
const samePageHashTarget = (event: MouseEvent): { target: HTMLElement; hash: string } | null => {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  if (!(event.target instanceof Element)) return null;

  const anchor = event.target.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if ((anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return null;

  const url = new URL(anchor.href);
  const here = window.location;
  if (!url.hash || url.origin !== here.origin || url.pathname !== here.pathname || url.search !== here.search) {
    return null;
  }

  let id: string;
  try {
    id = decodeURIComponent(url.hash.slice(1));
  } catch {
    return null;
  }
  const target = id ? document.getElementById(id) : null;
  return target ? { target, hash: url.hash } : null;
};

/**
 * Lenis smooth scrolling for the marketing pages. Skipped for reduced motion and touch screens, which keep
 * native scrolling (and native anchor jumps).
 *
 * In-page anchor links (e.g. "#carry") are routed through Lenis: a capture-phase listener runs before
 * next/link's handler, scrolls to the target (honouring its `scroll-margin-top`, so the sticky header doesn't
 * cover it), records the hash in history and moves focus there like a native jump.
 */
export default function SmoothScrollProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Touch screens keep native momentum scrolling (Lenis leaves touch alone anyway), so skip the
    // per-frame loop entirely there.
    const isTouch = window.matchMedia("(pointer: coarse)").matches;
    if (prefersReducedMotion || isTouch) return;

    const lenis = new Lenis({
      lerp: 0.1,
      duration: 1.2,
      smoothWheel: true,
    });

    let frame = 0;
    function raf(time: number) {
      lenis.raf(time);
      frame = requestAnimationFrame(raf);
    }
    frame = requestAnimationFrame(raf);

    const onClick = (event: MouseEvent) => {
      const hit = samePageHashTarget(event);
      if (!hit) return;
      event.preventDefault();

      // Absolute position from the live scroll offset rather than Lenis's own (which lags an instant
      // native scroll by a frame), less the target's scroll-margin-top, which Lenis ignores.
      const { target, hash } = hit;
      const scrollMargin = parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
      lenis.scrollTo(target.getBoundingClientRect().top + window.scrollY - scrollMargin);
      if (window.location.hash !== hash) window.history.pushState(null, "", hash);

      // A native jump moves the keyboard focus start point to the target; do the same. A temporary
      // tabindex makes a plain section focusable, and goes again once focus moves on.
      if (!target.hasAttribute("tabindex")) {
        target.setAttribute("tabindex", "-1");
        target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
      }
      target.focus({ preventScroll: true });
    };
    document.addEventListener("click", onClick, true);

    return () => {
      document.removeEventListener("click", onClick, true);
      cancelAnimationFrame(frame);
      lenis.destroy();
    };
  }, []);

  return <>{children}</>;
}
