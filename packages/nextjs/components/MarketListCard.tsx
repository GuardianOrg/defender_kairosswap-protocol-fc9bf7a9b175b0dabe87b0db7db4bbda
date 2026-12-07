import React from "react";
import Image from "next/image";
import Link from "next/link";
import { ChevronRightIcon } from "@heroicons/react/20/solid";
import type { marketClickAttrs } from "~~/utils/analytics";
import MARKET_IMAGES from "~~/utils/marketImgs";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/**
 * Building blocks for the phone/tablet market cards on /markets and /earn (MarketsTable and
 * EarnMarketsTable render the desktop table at lg+). A card leads with what tells markets apart —
 * collateral and term — and demotes the oracle's long description to a one-line subtitle, then lists
 * each side of the pair as a tappable row.
 */

const isPlaceholder = (description: string | null | undefined) =>
  !description || description === "Loading..." || description === "Oracle";

/** Chain names oracles bake into their descriptions; the network is already chosen in the filter bar. */
const CHAIN_WORDS = new Set(["ethereum", "mainnet", "base", "arbitrum", "optimism", "sepolia", "polygon"]);

/**
 * "Aave V3 Ethereum USDC variable borrow index" → "Aave V3 · variable borrow": drops the collateral
 * symbol (already the card title), the chain, a trailing "index" and any parenthetical, and puts a dot
 * between the protocol (up to its version word, e.g. "V3" or "Blue") and the rate it tracks.
 */
export const marketCardSubtitle = (description: string | null | undefined, tokenSymbol?: string | null) => {
  if (isPlaceholder(description)) return description || "--";
  const symbol = tokenSymbol?.toLowerCase();
  const words = description!
    .replace(/\([^)]*\)/g, " ")
    .split(/\s+/)
    .filter(w => w && w.toLowerCase() !== symbol && !CHAIN_WORDS.has(w.toLowerCase()));
  if (words.length > 1 && words[words.length - 1].toLowerCase() === "index") words.pop();
  const versionAt = words.findIndex(w => /^v\d+$/i.test(w) || w.toLowerCase() === "blue");
  const split = versionAt >= 0 ? versionAt + 1 : 1;
  const protocol = words.slice(0, split).join(" ");
  const rate = words.slice(split).join(" ");
  return rate ? `${protocol} · ${rate}` : protocol || description!;
};

export const MarketCardHeader: React.FC<{
  oracleDescription: string | null | undefined;
  descriptionLoading: boolean;
  tokenSymbol: string | null | undefined;
  term: string;
}> = ({ oracleDescription, descriptionLoading, tokenSymbol, term }) => {
  const firstWord = isPlaceholder(oracleDescription) ? null : oracleDescription!.split(" ")[0]?.toLowerCase();
  const protocolIcon = firstWord ? MARKET_IMAGES[firstWord] : null;
  const tokenIcon = tokenSymbol ? TOKEN_IMAGES[tokenSymbol.toLowerCase()] : null;
  const hideOnError = (e: React.SyntheticEvent<HTMLImageElement>) => {
    e.currentTarget.style.display = "none";
  };

  return (
    <div className="flex items-center gap-3 px-4 py-3">
      {/* Protocol mark with the collateral token badged on its corner. */}
      <div className="relative h-9 w-9 shrink-0" aria-hidden="true">
        {protocolIcon ? (
          <Image src={protocolIcon} alt="" width={36} height={36} className="rounded-lg" onError={hideOnError} />
        ) : (
          <div className="h-9 w-9 rounded-lg bg-base-300" />
        )}
        {tokenIcon && (
          <Image
            src={tokenIcon}
            alt=""
            width={16}
            height={16}
            className="absolute -bottom-1 -right-1 rounded-full ring-2 ring-base-100"
            onError={hideOnError}
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="truncate text-[17px]! font-semibold! leading-snug! mb-0! [font-family:inherit]! tracking-normal!">
          {tokenSymbol ?? "--"} · {term}
        </h3>
        {descriptionLoading ? (
          <div className="skeleton mt-1 h-4 w-40" aria-hidden="true" />
        ) : (
          <p
            className="m-0 truncate text-[15px] leading-snug text-base-content/60"
            title={oracleDescription ?? undefined}
          >
            {marketCardSubtitle(oracleDescription, tokenSymbol)}
          </p>
        )}
      </div>
    </div>
  );
};

/**
 * One side of a pair: direction badge over a muted line of details on the left, the side's headline
 * number (label over value) on the right, and a chevron. `srContext` names the market for screen
 * readers, since the row itself only carries the side's numbers.
 */
export const MarketCardRow: React.FC<{
  href: string;
  srContext: string;
  badge: React.ReactNode;
  /** Secondary figures, joined with " · ". Each stays on one line; at the narrowest widths the last wraps. */
  details: React.ReactNode[];
  metricLabel: string;
  metricTitle?: string;
  metric: React.ReactNode;
  /** `Market Clicked` data attributes for this row (utils/analytics). */
  marketAttrs?: ReturnType<typeof marketClickAttrs>;
}> = ({ href, srContext, badge, details, metricLabel, metricTitle, metric, marketAttrs }) => (
  <Link
    href={href}
    {...marketAttrs}
    className="list-row-press flex min-h-16 items-center gap-3 border-t border-base-content/10 px-4 py-2.5 text-base-content hover:bg-base-200/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
  >
    <span className="sr-only">{srContext}, </span>
    <div className="min-w-0 flex-1">
      {badge}
      <div className="mt-1 text-[13px] leading-tight text-base-content/60 tabular-nums">
        {details.map((d, i) => (
          <React.Fragment key={i}>
            {i > 0 && " · "}
            <span className="whitespace-nowrap">{d}</span>
          </React.Fragment>
        ))}
      </div>
    </div>
    <div className="shrink-0 text-right">
      <div className="text-[11px] font-medium uppercase tracking-wide text-base-content/60" title={metricTitle}>
        {metricLabel}
      </div>
      <div className="font-mono text-[17px] font-bold leading-tight tabular-nums">{metric}</div>
    </div>
    <ChevronRightIcon className="h-5 w-5 shrink-0 text-base-content/30" aria-hidden="true" />
  </Link>
);
