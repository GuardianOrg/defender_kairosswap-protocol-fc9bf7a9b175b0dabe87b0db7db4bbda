"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { XMarkIcon } from "@heroicons/react/24/outline";
import { useWalletFunnel } from "~~/components/analytics/useWalletFunnel";
import { useGeolocation } from "~~/contexts/GeolocationContext";
import {
  CONSENT_KEY,
  PRIVACY_CHOICES_EVENT,
  cleanMarket,
  currentFlow,
  flowPage,
  getAnalyticsMode,
  markHandoff,
  readConsent,
  resetFlow,
  setAnalyticsContext,
  setFlow,
  startAnalytics,
  stopAnalytics,
  takeHandoff,
  track,
  useAnalyticsStarted,
  writeConsent,
} from "~~/utils/analytics";
import { IN_PAGE_SURFACES } from "~~/utils/analytics/inPageSurfaces";
import {
  type Consent,
  landingUtms,
  navItemFromHref,
  nextFlow,
  pageTemplate,
  productLineFor,
  shouldAskConsent,
  trackingAllowed,
} from "~~/utils/analytics/pageContext";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";
import { BET_ENABLED } from "~~/utils/rateUpDown/betEnabled";
import { isDevFlagSet } from "~~/utils/scaffold-eth";

// The lg breakpoint, where MobileTabBar hides and the desktop header nav shows.
const DESKTOP_NAV_QUERY = "(min-width: 64rem)";

/** Route template and product line; any route we don't know (a 404) collapses to `/[other]`. */
const pageContext = (pathname: string, params: ReturnType<typeof useParams>, view?: string | null) => {
  const template = pageTemplate(pathname, params);
  // With NEXT_PUBLIC_BET_ENABLED=true (and the order book off), /predict is the rate up/down bet page, reported as
  // its own product line; /predict/bet is that page on dev and local once the order book is on.
  const productLine =
    (BET_ENABLED && !ORDER_BOOK_ENABLED && template === "/predict") || template === "/predict/bet"
      ? "bet"
      : productLineFor(template, view);
  return { page: productLine === "other" ? "/[other]" : template, productLine };
};

const browserSignals = () => {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  const dnt = nav.doNotTrack === "1" || (window as Window & { doNotTrack?: string }).doNotTrack === "1";
  return { gpc: nav.globalPrivacyControl === true, dnt };
};

/**
 * Mixpanel wiring (tasks/plan-analytics.md): decides whether this visit may be measured, sends
 * `Page Viewed` on every route, turns clicks on marked elements into `Nav Clicked`, `CTA Clicked`
 * and `Market Clicked` through one delegated listener, and sends the wallet funnel's `Wallet Connected`
 * and `Wallet Ready` (useWalletFunnel). Renders the consent banner for visitors who
 * must be asked first (EEA, UK, Switzerland; an unknown country is neither asked nor measured) and
 * when "Privacy choices" is opened from the footer. Mounted once inside ScaffoldEthApp; renders nothing when analytics is off.
 */
export const Analytics = () => {
  const pathname = usePathname();
  const params = useParams();
  const { location, isLoading: geoLoading } = useGeolocation();
  const [enabled, setEnabled] = useState(false);
  const started = useAnalyticsStarted();
  const [consent, setConsent] = useState<Consent>(null);
  const [bannerOpen, setBannerOpen] = useState(false);
  const lastTrackedPath = useRef<string | null>(null);
  // The last page viewed in this tab (the next one's prev_page) and its product line (for hand-offs).
  const previous = useRef<{ page: string; productLine: string } | null>(null);
  // Set when "Privacy choices" opened the banner, so focus moves into it and returns afterwards.
  const openedFrom = useRef<HTMLElement | null>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  // Captured when the page loads, so a visitor who accepts later still gets their real landing page
  // and campaign tags.
  const landing = useRef<{ page: string; utms: Record<string, string> } | null>(null);

  useEffect(() => {
    landing.current = {
      page: pageContext(window.location.pathname, params).page,
      utms: landingUtms(window.location.search),
    };
    setEnabled(getAnalyticsMode() !== "off");
    setConsent(readConsent());
    // Mount-only: the landing page is whatever was loaded first.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Decide once the answer is known: a choice already made or Do Not Track settles it at once; otherwise
  // wait for geolocation. An unknown country is not measured, and gets no banner.
  useEffect(() => {
    if (!enabled) return;
    const signals = browserSignals();
    if (geoLoading && consent === null && !signals.dnt) return;
    const inputs = { consent, location, ...signals };
    if (trackingAllowed(inputs)) {
      startAnalytics();
      return;
    }
    // Not measured on this load (declined, Do Not Track, GPC, unknown country, or still to be asked): also
    // clears anything a visit measured earlier left in this browser. Our consent choice is kept.
    stopAnalytics();
    if (shouldAskConsent(inputs)) setBannerOpen(true);
  }, [enabled, geoLoading, consent, location]);

  // A Decline in another tab applies here too.
  useEffect(() => {
    if (!enabled) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== CONSENT_KEY || event.newValue !== "denied") return;
      setConsent("denied");
      stopAnalytics();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [enabled]);

  // Measuring stopped (a Decline): if the visitor accepts later in this page load, the page they are on
  // is a fresh entry, sent again with no previous page.
  useEffect(() => {
    if (started) return;
    lastTrackedPath.current = null;
    previous.current = null;
  }, [started]);

  // Context that never changes within a page load, plus the device-dependent menu layout.
  useEffect(() => {
    if (!started) return;
    // Team browsers set the existing isDev flag; every report filters on is_internal.
    const isInternal = window.location.hostname === "localhost" || isDevFlagSet();
    const media = window.matchMedia(DESKTOP_NAV_QUERY);
    const setLayout = () => setAnalyticsContext({ nav_layout: media.matches ? "desktop" : "mobile" });
    setAnalyticsContext({
      ...landing.current?.utms,
      landing_page: landing.current?.page,
      site: window.location.hostname,
      is_internal: isInternal,
      // Always true since launch (the pre-launch gate is gone); kept so existing reports that filter on it still work.
      app_live: true,
      mp_country_code: location ?? undefined,
    });
    setLayout();
    media.addEventListener("change", setLayout);
    return () => media.removeEventListener("change", setLayout);
  }, [started, location]);

  // One Page Viewed per route. Keyed on the pathname only: market pages rewrite ?chain= on load.
  useEffect(() => {
    if (!started || !pathname || lastTrackedPath.current === pathname) return;
    lastTrackedPath.current = pathname;
    const query = new URLSearchParams(window.location.search);
    const { page, productLine } = pageContext(pathname, params, query.get("view"));
    // The same route as the last view (a market page's Fixed/Floating switch, or a reload) is the same
    // journey; any other page starts from a hand-off or its own product line.
    const sameRoute = (previous.current?.page ?? flowPage()) === page;
    const flow = nextFlow({
      src: query.get("src"),
      handoff: takeHandoff() ?? (sameRoute ? currentFlow() : null),
      page,
      productLine,
      current: currentFlow(),
    });
    setFlow(flow, page);
    setAnalyticsContext({
      page,
      product_line: productLine,
      flow,
      prev_page: previous.current?.page ?? "(entry)",
    });
    previous.current = { page, productLine };
    track("Page Viewed");
  }, [started, pathname, params]);

  // After Page Viewed, so a wallet already connected when the visitor accepts is reported after the page.
  useWalletFunnel();

  // Capture phase on window, so it runs before handlers that call preventDefault on hash links.
  useEffect(() => {
    if (!started) return;
    const onClick = (event: MouseEvent) => {
      if (event.type === "auxclick" && event.button !== 1) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const link = target.closest<HTMLAnchorElement>("a[href]");
      // A click that opens another tab (modifier, middle click, target="_blank", another site) leaves
      // this tab where it is.
      const newTab =
        event.type === "auxclick" ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (!!link && ((link.target !== "" && link.target !== "_self") || link.origin !== window.location.origin));

      const market = target.closest<HTMLElement>("[data-mkt]");
      if (market) {
        // A middle click opens a link in a new tab, but on a desktop table row (router.push) it opens nothing.
        if (event.type === "auxclick" && !link) return;
        const position = Number(market.dataset.mktPos);
        const surface = market.dataset.mktSurface;
        track("Market Clicked", {
          market: cleanMarket(market.dataset.mkt),
          surface,
          position: Number.isFinite(position) ? position : undefined,
        });
        // The page this opens (a market page, /borrow from carry) belongs to the journey it came from;
        // one opened in another tab hands nothing over here.
        if (previous.current && !newTab && !IN_PAGE_SURFACES.has(surface ?? "")) {
          markHandoff(previous.current.productLine);
        }
        return;
      }

      const cta = target.closest<HTMLElement>("[data-analytics]");
      if (cta) {
        track("CTA Clicked", {
          cta: cta.dataset.analytics,
          use_case: cta.dataset.useCase,
          target: cta.dataset.cta,
        });
        return;
      }

      const menu = link?.closest<HTMLElement>("[data-nav-menu]");
      if (link && menu) {
        // The current page's own Get Started link does nothing (§9.5): no reset, no Nav Clicked.
        if (link.hasAttribute("data-nav-inert")) return;
        // A menu pick leaves the journey (and any hand-off a recent market click left behind), so a
        // page outside a product line reads `none`. One opened in another tab leaves this tab's alone.
        if (!newTab) resetFlow();
        track("Nav Clicked", {
          menu: menu.dataset.navMenu,
          item: navItemFromHref(link.getAttribute("href") ?? "", window.location.origin),
        });
      }
    };
    window.addEventListener("click", onClick, true);
    window.addEventListener("auxclick", onClick, true);
    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("auxclick", onClick, true);
    };
  }, [started]);

  // Footer "Privacy choices" reopens the banner for anyone.
  useEffect(() => {
    if (!enabled) return;
    const open = () => {
      openedFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setBannerOpen(true);
    };
    window.addEventListener(PRIVACY_CHOICES_EVENT, open);
    return () => window.removeEventListener(PRIVACY_CHOICES_EVENT, open);
  }, [enabled]);

  const close = useCallback(() => {
    setBannerOpen(false);
    openedFrom.current?.focus();
    openedFrom.current = null;
  }, []);

  // Only a visitor the law requires us to ask must answer; anyone else (a choice already made, Do Not Track
  // or Global Privacy Control, a country that needs no consent, or an unknown one) can dismiss the banner
  // without making one. It only opens in the browser, so the signals are never read on the server.
  const dismissible = bannerOpen && !shouldAskConsent({ consent, location, ...browserSignals() });

  useEffect(() => {
    if (!bannerOpen) return;
    if (openedFrom.current) firstChoice.current?.focus();
    if (!dismissible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [bannerOpen, dismissible, close]);

  const accept = useCallback(() => {
    writeConsent("granted");
    setConsent("granted");
    close();
  }, [close]);

  const decline = useCallback(() => {
    writeConsent("denied");
    setConsent("denied");
    stopAnalytics();
    close();
  }, [close]);

  if (!enabled) return null;

  const status = started
    ? "measuring this browser"
    : browserSignals().dnt
      ? "not measuring this browser (it sends Do Not Track)"
      : browserSignals().gpc && consent === null
        ? "not measuring this browser (it sends Global Privacy Control)"
        : "not measuring this browser";

  // The live region stays in the page while the banner is closed, so screen readers announce it when it
  // opens.
  return (
    <div
      aria-live="polite"
      className="fixed inset-x-0 z-50 flex justify-center px-4 pointer-events-none bottom-[calc(1rem+var(--app-bottom-inset,0px))]"
    >
      {bannerOpen && (
        <div
          role="region"
          aria-label="Analytics choices"
          className="card relative bg-base-200 border border-base-content/10 shadow-xl w-full max-w-xl pointer-events-auto"
        >
          <div className="card-body gap-3 p-4 sm:p-5">
            {dismissible && (
              <button
                type="button"
                className="btn btn-ghost btn-sm btn-square absolute right-2 top-2"
                aria-label="Close"
                onClick={close}
              >
                <XMarkIcon className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
            <p className={`text-sm text-base-content/80 ${dismissible ? "pr-8" : ""}`}>
              We&apos;d like to measure which pages, markets and kinds of trades people use, with Mixpanel, so we can
              improve Kairos. Mixpanel stores a random ID on this device. We never record your wallet address,
              transaction hashes or amounts.{" "}
              <Link href="/privacy#analytics" className="link link-hover text-base-content">
                Privacy Policy
              </Link>
            </p>
            {dismissible && <p className="text-xs text-base-content/60">Currently: {status}.</p>}
            {/* Equal weight for both answers: a fainter Decline would nudge toward consent. */}
            <div className="card-actions justify-end gap-2">
              <button
                ref={firstChoice}
                type="button"
                className="btn btn-outline btn-sm min-h-11 sm:min-h-8"
                onClick={decline}
              >
                Decline
              </button>
              <button type="button" className="btn btn-outline btn-sm min-h-11 sm:min-h-8" onClick={accept}>
                Accept
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
