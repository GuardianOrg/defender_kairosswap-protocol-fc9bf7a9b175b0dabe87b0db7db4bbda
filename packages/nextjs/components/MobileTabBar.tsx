"use client";

import { type ComponentType, type SVGProps, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTheme } from "next-themes";
import {
  AcademicCapIcon,
  ArrowTopRightOnSquareIcon,
  ArrowsRightLeftIcon,
  BanknotesIcon as BanknotesOutline,
  BookOpenIcon,
  BriefcaseIcon as BriefcaseOutline,
  ChatBubbleLeftRightIcon,
  ChevronRightIcon,
  FlagIcon,
  LockClosedIcon as LockOutline,
  MapIcon,
  MoonIcon,
  EllipsisHorizontalCircleIcon as MoreOutline,
  NewspaperIcon,
  ArrowTrendingUpIcon as PredictOutline,
  QueueListIcon,
  ReceiptPercentIcon,
  ShieldCheckIcon as ShieldOutline,
  SunIcon,
  TrophyIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import {
  BanknotesIcon as BanknotesSolid,
  BriefcaseIcon as BriefcaseSolid,
  EllipsisHorizontalCircleIcon as MoreSolid,
  ArrowTrendingUpIcon as PredictSolid,
  ShieldCheckIcon as ShieldSolid,
} from "@heroicons/react/24/solid";
import { GET_STARTED_LINK, borrowingMenuLinks, useMenuLinks } from "~~/components/Header";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { ORDER_BOOK_PATH } from "~~/utils/orderBookFlag";
import { isGetStartedPath } from "~~/utils/trade/urlState";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * Primary destinations, in tab order: the header nav's products, then Portfolio. Anything else in the menu, plus the
 * borrowing pages (Borrow Fixed, Fixed Rates), goes to the More sheet, with Get Started first.
 */
const TABS: { href: string; label: string; icon: Icon; activeIcon: Icon; match: (path: string) => boolean }[] = [
  {
    href: "/predict",
    label: "Predict",
    icon: PredictOutline,
    activeIcon: PredictSolid,
    match: p => p === "/predict" || p.startsWith("/predict/"),
  },
  {
    href: "/markets",
    label: "Hedge",
    icon: ShieldOutline,
    activeIcon: ShieldSolid,
    match: p => p.startsWith("/markets") || p.startsWith("/market/"),
  },
  {
    href: "/earn",
    label: "Earn",
    icon: BanknotesOutline,
    activeIcon: BanknotesSolid,
    match: p => p.startsWith("/earn") || p.startsWith("/vaults"),
  },
  {
    href: "/portfolio",
    label: "Portfolio",
    icon: BriefcaseOutline,
    activeIcon: BriefcaseSolid,
    match: p => p.startsWith("/portfolio"),
  },
];

const MORE_ICONS: Record<string, Icon> = {
  [GET_STARTED_LINK.href]: MapIcon,
  "/borrow": LockOutline,
  "/fix-rate": ReceiptPercentIcon,
  [ORDER_BOOK_PATH]: QueueListIcon,
  "/carry": ArrowsRightLeftIcon,
  "/leaderboard": TrophyIcon,
  "/quest": FlagIcon,
  "/learn": AcademicCapIcon,
  "/blog": NewspaperIcon,
  "https://docs.kairosswap.com": BookOpenIcon,
  "/contact": ChatBubbleLeftRightIcon,
  "/tools": WrenchScrewdriverIcon,
};

/**
 * iOS-style bottom tab bar for phones and tablets (hidden at lg+, where the header nav takes over).
 *
 * A flow spacer at the end of the page keeps
 * the last content above the bar, and `html:has(.mobile-tabbar)` raises --app-bottom-inset so other
 * bottom-anchored UI (toasts, the onboarding pill) clears it.
 */
export const MobileTabBar = () => {
  const pathname = usePathname() ?? "/";
  const menuLinks = useMenuLinks({ includeSiteLinks: true });
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => setMoreOpen(false), [pathname]);

  const tabHrefs = new Set(TABS.map(t => t.href));
  const moreLinks = [
    GET_STARTED_LINK,
    ...borrowingMenuLinks,
    ...menuLinks.filter(l => l.href !== GET_STARTED_LINK.href),
  ].filter(l => !tabHrefs.has(l.href));
  // On /get-started its own row does nothing but close the sheet (§9.5): restarting is the flow's job.
  const onGetStarted = isGetStartedPath(pathname);
  const moreActive = moreLinks.some(l => !l.target && pathname.startsWith(l.href));

  return (
    <>
      {/* In-flow spacer so the page's last content can scroll clear of the fixed bar. */}
      <div
        aria-hidden="true"
        className="h-[calc(var(--app-tabbar-h)+env(safe-area-inset-bottom))] shrink-0 lg:hidden"
      />
      <nav
        aria-label="Primary"
        className="mobile-tabbar fixed inset-x-0 bottom-0 z-40 select-none border-t border-base-content/10 bg-base-100/80 pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] backdrop-blur-xl backdrop-saturate-150 lg:hidden"
      >
        <ul className="mx-auto flex h-[var(--app-tabbar-h)] max-w-lg items-stretch" data-nav-menu="tab_bar">
          {TABS.map(({ href, label, icon: Outline, activeIcon: Solid, match }) => {
            const active = match(pathname);
            const TabIcon = active ? Solid : Outline;
            return (
              <li key={href} className="flex-1">
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={`tabbar-item flex h-full flex-col items-center justify-center gap-0.5 text-[10px] font-medium tracking-wide ${
                    active ? "text-primary" : "text-base-content/55"
                  }`}
                >
                  <TabIcon className="h-6 w-6" aria-hidden="true" />
                  <span>{label}</span>
                </Link>
              </li>
            );
          })}
          <li className="flex-1">
            <button
              type="button"
              onClick={() => setMoreOpen(true)}
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              className={`tabbar-item flex h-full w-full flex-col items-center justify-center gap-0.5 text-[10px] font-medium tracking-wide ${
                moreActive || moreOpen ? "text-primary" : "text-base-content/55"
              }`}
            >
              {moreActive || moreOpen ? (
                <MoreSolid className="h-6 w-6" aria-hidden="true" />
              ) : (
                <MoreOutline className="h-6 w-6" aria-hidden="true" />
              )}
              <span>More</span>
            </button>
          </li>
        </ul>
      </nav>

      <BottomSheet open={moreOpen} onClose={() => setMoreOpen(false)} title="More">
        <ul className="overflow-hidden rounded-2xl bg-base-content/[0.06]" data-nav-menu="more_sheet">
          {moreLinks.map(({ label, href, target }) => {
            const RowIcon = MORE_ICONS[href] ?? ChevronRightIcon;
            const external = !!target;
            const inert = onGetStarted && href === GET_STARTED_LINK.href;
            return (
              <li key={href} className="border-b border-base-content/5 last:border-b-0">
                <Link
                  href={href}
                  target={target}
                  rel={external ? "noopener noreferrer" : undefined}
                  aria-current={inert ? "page" : undefined}
                  data-nav-inert={inert ? "" : undefined}
                  onClick={e => {
                    if (inert) e.preventDefault();
                    setMoreOpen(false);
                  }}
                  className="list-row-press flex min-h-[52px] items-center gap-3 px-4 text-[17px]"
                >
                  <span className="grid h-8 w-8 place-items-center rounded-lg bg-primary/10 text-primary">
                    <RowIcon className="h-5 w-5" aria-hidden="true" />
                  </span>
                  <span className="flex-1">{label}</span>
                  {external ? (
                    <>
                      <ArrowTopRightOnSquareIcon className="h-4 w-4 text-base-content/40" aria-hidden="true" />
                      <span className="sr-only">(opens in a new tab)</span>
                    </>
                  ) : (
                    <ChevronRightIcon className="h-4 w-4 text-base-content/30" aria-hidden="true" />
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
        <AppearanceRow />
      </BottomSheet>
    </>
  );
};

/** Light/dark switch styled as an iOS settings row (SwitchTheme uses a fixed input id, so it can't be reused here). */
const AppearanceRow = () => {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  const dark = resolvedTheme === "dark";
  return (
    <label className="mt-4 flex min-h-[52px] cursor-pointer items-center gap-3 rounded-2xl bg-base-content/[0.06] px-4 text-[17px]">
      <span className="grid h-8 w-8 place-items-center rounded-lg bg-primary/10 text-primary">
        {dark ? (
          <MoonIcon className="h-5 w-5" aria-hidden="true" />
        ) : (
          <SunIcon className="h-5 w-5" aria-hidden="true" />
        )}
      </span>
      <span className="flex-1">Dark mode</span>
      <input
        type="checkbox"
        role="switch"
        className="toggle toggle-primary"
        checked={dark}
        onChange={() => setTheme(dark ? "light" : "dark")}
      />
    </label>
  );
};

export default MobileTabBar;
