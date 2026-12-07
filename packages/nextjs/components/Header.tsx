"use client";

import React, { useEffect, useState } from "react";
import { BugAntIcon } from "@heroicons/react/24/outline";
import { KairosV1Header } from "~~/components/headers/KairosV1Header";
import { ORDER_BOOK_ENABLED, ORDER_BOOK_PATH } from "~~/utils/orderBookFlag";
import { PLAYBOOK_SCHEDULED } from "~~/utils/quests/playbookSchedule";

// ---- Shared types and hooks used by all header variants ----

export type HeaderMenuLink = {
  label: string;
  href: string;
  icon?: React.ReactNode;
  target?: string;
};

/** The guided first trade (/get-started). First in every menu: the desktop header, the mobile More sheet, the footer. */
export const GET_STARTED_LINK: HeaderMenuLink = { label: "Get Started", href: "/get-started" };

/**
 * The header nav, led by Predict (tasks/plan-predict-focus.md), with three products: Predict, Hedge (the pool markets,
 * a different use: locking a rate rather than calling one) and Earn. Portfolio has its own button beside Connect.
 */
export const appMenuLinks: HeaderMenuLink[] = [
  GET_STARTED_LINK,
  { label: "Predict", href: "/predict" },
  { label: "Hedge", href: "/markets" },
  { label: "Earn", href: "/earn" },
  { label: "Leaderboard 🏆", href: "/leaderboard" },
];

// Kept out of the header nav, but listed in the footer's Product column and the mobile More sheet. Carry, like Borrow
// Fixed (borrowingMenuLinks), asks more of a newcomer than the nav's products: a loan to pair with a swap.
export const moreProductLinks: HeaderMenuLink[] = [
  { label: "Carry", href: "/carry" },
  // With the order book on (utils/orderBookFlag.ts), Predict is its Up/Down cards and the book has its own item.
  ...(ORDER_BOOK_ENABLED ? [{ label: "Order Book", href: ORDER_BOOK_PATH }] : []),
  // The quest, once it has dates (utils/quests/playbookSchedule.ts). Out of the header nav (Vince, 2026-11-10: "remove
  // the quest link from the main navigation, it can go in the footer"); the banner on every page links to it too.
  ...(PLAYBOOK_SCHEDULED ? [{ label: "Quest", href: "/quest" }] : []),
  { label: "Portfolio", href: "/portfolio" },
];

// The footer's Borrowing column (also in the mobile More sheet); these pages stay out of the header nav.
// Aave and Morpho are the protocol landing pages (components/ProtocolLanding).
export const borrowingMenuLinks: HeaderMenuLink[] = [
  { label: "Borrow Fixed", href: "/borrow" },
  { label: "Fixed Rates", href: "/fix-rate" },
  { label: "Aave", href: "/aave" },
  { label: "Morpho", href: "/morpho" },
];

// Kept out of the desktop nav (the footer lists them) but still offered in the mobile menus.
const siteMenuLinks: HeaderMenuLink[] = [
  { label: "Swaps 101", href: "/learn" },
  { label: "Reference Rates", href: "/reference-rates" },
  { label: "Blog", href: "/blog" },
  { label: "Docs", href: "https://docs.kairosswap.com", target: "_blank" },
  { label: "Contact", href: "/contact" },
];

const debugMenuLinks: HeaderMenuLink[] = [
  {
    label: "Admin Tools",
    href: "/tools",
    icon: <BugAntIcon className="h-4 w-4" />,
  },
];

/** Header nav links. Pass `includeSiteLinks` for mobile menus, which also carry Carry, Blog / Docs / Contact. */
export const useMenuLinks = ({ includeSiteLinks = false }: { includeSiteLinks?: boolean } = {}): HeaderMenuLink[] => {
  const [isDev, setIsDev] = useState(false);

  useEffect(() => {
    const isLocalhost = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
    const localStorageDev = localStorage.getItem("isDev") === "true";
    setIsDev(isLocalhost || localStorageDev);
  }, []);

  return [
    ...appMenuLinks,
    ...(includeSiteLinks ? [...moreProductLinks, ...siteMenuLinks] : []),
    ...(isDev ? debugMenuLinks : []),
  ];
};

export const Header = () => {
  return <KairosV1Header />;
};
