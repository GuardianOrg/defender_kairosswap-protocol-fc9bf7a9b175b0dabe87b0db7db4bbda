import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { hardhat } from "viem/chains";
import { CurrencyDollarIcon, MagnifyingGlassIcon } from "@heroicons/react/24/outline";
import {
  GET_STARTED_LINK,
  type HeaderMenuLink,
  appMenuLinks,
  borrowingMenuLinks,
  moreProductLinks,
} from "~~/components/Header";
import { SwitchTheme } from "~~/components/SwitchTheme";
import { Faucet } from "~~/components/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { useGlobalState } from "~~/services/store/store";
import { PRIVACY_CHOICES_EVENT, getAnalyticsMode } from "~~/utils/analytics";
import { isGetStartedPath } from "~~/utils/trade/urlState";

// Below md each link is padded to a 44px tap target.
const footerLinkClass =
  "text-sm text-base-content/70! hover:text-base-content! transition-colors duration-200 max-md:inline-flex max-md:min-h-11 max-md:items-center";

type FooterColumn = { title: string; links: HeaderMenuLink[] };

// Get Started leads Resources: the guided first trade is a way in, not a product of its own.
const resourceLinks: HeaderMenuLink[] = [
  GET_STARTED_LINK,
  { label: "Swaps 101", href: "/learn" },
  { label: "Reference Rates", href: "/reference-rates" },
  { label: "Documentation", href: "https://docs.kairosswap.com", target: "_blank" },
  { label: "Blog", href: "/blog" },
];

const companyLinks: HeaderMenuLink[] = [
  { label: "Careers", href: "/careers" },
  { label: "Contact Us", href: "/contact" },
];

const menuProductLinks = [...appMenuLinks, ...moreProductLinks];
// Leaderboard and Portfolio get a column of their own: the trader's standing and positions, not a product.
const accountHrefs = new Set(["/leaderboard", "/portfolio"]);
const accountLinks = menuProductLinks.filter(link => accountHrefs.has(link.href));
// Borrowing and account links get their own columns, and Get Started sits under Resources, so the Product column
// leaves them out.
const productLinks = menuProductLinks.filter(
  link =>
    link.href !== GET_STARTED_LINK.href &&
    !accountHrefs.has(link.href) &&
    !borrowingMenuLinks.some(b => b.href === link.href),
);

const openPrivacyChoices = () => window.dispatchEvent(new Event(PRIVACY_CHOICES_EVENT));

const legalLinks: HeaderMenuLink[] = [
  { label: "Terms of Service", href: "/terms" },
  { label: "Privacy Policy", href: "/privacy" },
];

/**
 * Site footer
 */
export const Footer = () => {
  const nativeCurrencyPrice = useGlobalState(state => state.nativeCurrency.price);
  const { targetNetwork } = useTargetNetwork();
  const isLocalNetwork = targetNetwork.id === hardhat.id;
  // On /get-started its own link does nothing, as in the header (§9.5): a soft navigation would drop rate/term/step
  // while the flow kept its place, and the nav listener would reset the journey mid-flow.
  const onGetStarted = isGetStartedPath(usePathname() ?? "");
  // Phones and tablets get MobileTabBar, whose More sheet already offers the footer's links and the
  // appearance switch, so below lg the footer shrinks to one quiet legal line.
  const year = new Date().getFullYear();
  // Only where analytics can run (a build with a Mixpanel token, or localhost); elsewhere there is nothing to choose.
  const [showPrivacyChoices, setShowPrivacyChoices] = useState(false);
  useEffect(() => setShowPrivacyChoices(getAnalyticsMode() !== "off"), []);
  const columns: FooterColumn[] = [
    { title: "Product", links: productLinks },
    { title: "Borrowing", links: borrowingMenuLinks },
    { title: "Account", links: accountLinks },
    { title: "Resources", links: resourceLinks },
    { title: "Company", links: companyLinks },
    { title: "Legal", links: legalLinks },
  ];

  return (
    // Below lg nothing floats over the page (it sat on body copy while scrolling). Local-network dev
    // tools keep their floating bar.
    <div className={`min-h-0 py-5 lg:px-1 ${isLocalNetwork ? "mb-11 lg:mb-0" : ""}`}>
      <div>
        <div
          className={`fixed ${isLocalNetwork ? "flex" : "hidden lg:flex"} justify-between items-center w-full z-10 p-4 bottom-0 left-0 pointer-events-none`}
        >
          <div className="flex flex-col md:flex-row gap-2 pointer-events-auto">
            {isLocalNetwork && nativeCurrencyPrice > 0 && (
              <div>
                <div className="btn btn-primary btn-sm font-normal gap-1 cursor-auto">
                  <CurrencyDollarIcon className="h-4 w-4" />
                  <span>{nativeCurrencyPrice.toFixed(2)}</span>
                </div>
              </div>
            )}
            {isLocalNetwork && (
              <>
                <Faucet />
                <Link href="/blockexplorer" passHref className="btn btn-primary btn-sm font-normal gap-1">
                  <MagnifyingGlassIcon className="h-4 w-4" />
                  <span>Block Explorer</span>
                </Link>
              </>
            )}
          </div>
        </div>
      </div>
      <div className="w-full border-t border-base-300 bg-base-100">
        <div className="container mx-auto px-4 py-8 max-lg:py-2">
          <div className="flex flex-wrap items-center justify-center gap-x-1 text-[13px] text-base-content/50 lg:hidden">
            <nav aria-label="Legal" className="contents" data-nav-menu="footer">
              <Link
                href="/terms"
                className="inline-flex min-h-11 items-center px-1 text-base-content/50! transition-colors hover:text-base-content! focus-visible:outline-2 focus-visible:outline-primary"
              >
                Terms
              </Link>
              <span aria-hidden="true">·</span>
              <Link
                href="/privacy"
                className="inline-flex min-h-11 items-center px-1 text-base-content/50! transition-colors hover:text-base-content! focus-visible:outline-2 focus-visible:outline-primary"
              >
                Privacy
              </Link>
              {showPrivacyChoices && (
                <>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={openPrivacyChoices}
                    className="inline-flex min-h-11 cursor-pointer items-center px-1 text-base-content/50 transition-colors hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
                  >
                    Privacy choices
                  </button>
                </>
              )}
            </nav>
            <span aria-hidden="true">·</span>
            <p className="px-1">&copy; {year} Kairos Labs, Inc.</p>
          </div>
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-6 max-lg:hidden">
            {/* Brand Section with Social Icons. Below xl it takes a row of its own, so the six link columns get the
                full width and no link wraps. */}
            <div className="text-center lg:col-span-6 lg:text-left xl:col-span-2">
              <h3 className="text-lg font-bold text-base-content mb-2">Kairos</h3>
              <p className="text-sm text-base-content/70 mb-3 lg:mb-4">Permissionless Interest Rate Swap Markets</p>

              {/* Social Media Icons */}
              <div className="flex justify-center lg:justify-start items-center gap-2 md:gap-4">
                <a
                  href="https://t.me/+IM8fDT0MJBBlNzUx"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost btn-sm btn-circle hover:btn-primary transition-all duration-200 !p-0 max-md:!size-11"
                  aria-label="Join our Telegram"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 24 24"
                    width="24"
                    height="24"
                    fill="currentColor"
                    className="w-6 h-6"
                    style={{ flexShrink: 0, minWidth: "24px" }}
                  >
                    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 00-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.95-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.74-.55 2.92-1.27 4.86-2.11 5.83-2.51 2.78-1.16 3.35-1.36 3.73-1.36.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .38z" />
                  </svg>
                </a>
                <a
                  href="https://x.com/intent/follow?screen_name=kairosswap"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost btn-sm btn-circle hover:btn-primary transition-all duration-200 !p-0 max-md:!size-11"
                  aria-label="Follow us on X"
                >
                  <span className="text-lg font-bold">𝕏</span>
                </a>
                <a
                  href="https://www.linkedin.com/company/kairosswap"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost btn-sm btn-circle hover:btn-primary transition-all duration-200 !p-0 max-md:!size-11"
                  aria-label="Follow us on LinkedIn"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 24 24"
                    width="24"
                    height="24"
                    fill="currentColor"
                    className="w-6 h-6"
                    style={{ flexShrink: 0, minWidth: "24px" }}
                  >
                    <path d="M19 0h-14c-2.761 0-5 2.239-5 5v14c0 2.761 2.239 5 5 5h14c2.762 0 5-2.239 5-5v-14c0-2.761-2.238-5-5-5zm-11 19h-3v-11h3v11zm-1.5-12.268c-.966 0-1.75-.79-1.75-1.764s.784-1.764 1.75-1.764 1.75.79 1.75 1.764-.783 1.764-1.75 1.764zm13.5 12.268h-3v-5.604c0-3.368-4-3.113-4 0v5.604h-3v-11h3v1.765c1.396-2.586 7-2.777 7 2.476v6.759z" />
                  </svg>
                </a>
              </div>
            </div>

            {/* Link columns, grouped by page type */}
            <nav
              aria-label="Footer"
              data-nav-menu="footer"
              className="grid grid-cols-2 gap-x-6 gap-y-6 text-left sm:grid-cols-3 lg:grid-cols-6 lg:col-span-6 xl:col-span-4"
            >
              {columns.map(({ title, links }) => (
                <div key={title}>
                  <h4 className="footer-title text-xs tracking-wider">{title}</h4>
                  <ul className="flex flex-col md:gap-2">
                    {links.map(({ label, href, target }) => {
                      const inert = onGetStarted && href === GET_STARTED_LINK.href;
                      return (
                        <li key={href}>
                          <Link
                            href={href}
                            target={target}
                            rel={target ? "noopener noreferrer" : undefined}
                            aria-current={inert ? "page" : undefined}
                            data-nav-inert={inert ? "" : undefined}
                            onClick={inert ? e => e.preventDefault() : undefined}
                            className={footerLinkClass}
                          >
                            {label}
                          </Link>
                        </li>
                      );
                    })}
                    {title === "Legal" && showPrivacyChoices && (
                      <li>
                        <button
                          type="button"
                          onClick={openPrivacyChoices}
                          className={`${footerLinkClass} cursor-pointer text-left`}
                        >
                          Privacy choices
                        </button>
                      </li>
                    )}
                  </ul>
                </div>
              ))}
            </nav>
          </div>

          {/* Bottom Section */}
          <div className={`border-t border-base-300 mt-5 pt-5 md:mt-8 md:pt-6 max-lg:hidden`}>
            <div className="flex flex-wrap justify-center items-center gap-x-6 gap-y-3">
              <p className="text-xs md:text-sm text-base-content/70 text-center">
                &copy; {year} Kairos Labs, Inc. All rights reserved.
              </p>
              {/* One toggle for every width (its input has a fixed id): pinned to the bottom-right corner
                  from lg, where the floating toolbar used to hold it; inline here below lg (without the
                  tab bar — its More sheet offers it). */}
              <div className="pointer-events-auto lg:fixed lg:bottom-4 lg:right-4 lg:z-10">
                <SwitchTheme />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
