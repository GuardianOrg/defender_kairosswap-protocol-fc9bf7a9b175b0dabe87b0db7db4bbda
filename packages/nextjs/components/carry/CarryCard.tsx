"use client";

import Link from "next/link";
import { InfoTip } from "~~/components/InfoTip";
import { marketClickAttrs } from "~~/utils/analytics";
import type { CarryOpportunity } from "~~/utils/carryTrades";
import { simpleInterest } from "~~/utils/fixRateScenarios";
import { formatSwapTerm } from "~~/utils/swapMarkets";

// The borrow leg opens on Borrow Fixed (/borrow), which offers loan terms of a week or more only, so shorter
// markets are left out here too.
const LOCK_LABEL = "Borrow fixed";

export const pct = (n: number) => `${n.toFixed(2)}%`;
const fmt = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(n));
const fmtUsdCompact = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact" }).format(n);
const fmtDate = (sec: number) =>
  new Date(sec * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

type CardProps = {
  o: CarryOpportunity;
  /** All-in borrow cost: fixed rate + protocol fee, annualized. */
  borrowPct: number;
  /** effectiveCarryPct for this card — already net of maturity pro-rating. */
  carryPct: number;
  notional: number;
  tokenSymbol: string;
  termSeconds: number;
  lockHref: string;
  /** marketLabel() of the market the lock opens, for its Market Clicked. */
  lockMarket: string;
};

/**
 * One carry trade: what it nets over the lock (Earn − Borrow, pro-rated to a fixed-yield token's maturity), its
 * breakdown and the two legs' buttons. /carry lists only profitable ones.
 */
export const CarryCard = ({
  o,
  borrowPct,
  carryPct,
  notional,
  tokenSymbol,
  termSeconds,
  lockHref,
  lockMarket,
}: CardProps) => {
  const net = simpleInterest(notional, carryPct, termSeconds);
  const nowSec = Math.floor(Date.now() / 1000);
  const daysToMaturity = o.maturity ? Math.round((o.maturity - nowSec) / 86400) : undefined;
  const termDays = Math.round(termSeconds / 86400);
  const earnsPartOfTerm = daysToMaturity !== undefined && daysToMaturity < termDays;
  const earnDays = Math.max(0, daysToMaturity ?? 0);

  return (
    <div className="card bg-base-200 border border-base-content/10 hover:border-success/40 transition-colors">
      <div className="card-body p-5 gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge badge-outline badge-sm font-mono uppercase">{o.category}</span>
          <span className="badge badge-ghost badge-sm">{o.chain}</span>
          {o.fixedYield && <span className="badge badge-success badge-sm">Fixed yield</span>}
        </div>
        <h3 className="card-title text-base leading-snug">{o.name}</h3>

        {/* The headline is what the whole trade nets over the lock; Earn and Borrow are its breakdown. Divs, not
            <p>: Aurora gives card paragraphs 16px margins, which pull this block apart. */}
        <div className="flex flex-col gap-2 py-2">
          <div className="text-[11px] uppercase tracking-wider text-base-content/50">
            Net carry
            <InfoTip width="w-64" align="left" label="Net carry">
              Net carry = (what the asset earns over the {termDays}-day lock − what the borrow costs over it), as a
              yearly rate. Earn is an APY, converted to its actual return over the lock
              {earnsPartOfTerm
                ? `, and this token earns only for the ${earnDays} days to maturity while the borrow runs all ${termDays}`
                : ""}
              , so it can be less than Earn − Borrow.
            </InfoTip>
          </div>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="metric-value text-3xl text-success">
              +{pct(carryPct)}
              <span className="ml-1.5 text-sm font-normal text-base-content/50">/ yr</span>
            </span>
            <span className="text-sm text-base-content/70">
              <span className="font-mono text-success">
                +{fmt(net)} {tokenSymbol}
              </span>{" "}
              on {fmt(notional)} over {formatSwapTerm(termSeconds)}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-base-content/60">
            <span>
              Earn {pct(o.apyPct)} APY{earnsPartOfTerm ? ` (${earnDays} of ${termDays} days)` : ""}
            </span>
            <span>
              Borrow <span className="text-primary">{pct(borrowPct)}</span>
            </span>
          </div>
        </div>

        <ul className="text-xs text-base-content/60 space-y-1">
          {o.rewardApyPct > 0 && <li>+ {pct(o.rewardApyPct)} in incentives, not counted above</li>}
          {o.tvlUsd > 0 && <li>{fmtUsdCompact(o.tvlUsd)} TVL</li>}
          {o.maturity && daysToMaturity !== undefined && (
            <li>
              Matures {fmtDate(o.maturity)} ({daysToMaturity}d)
              {daysToMaturity > termDays
                ? ` — the lock covers ${termDays}d; roll it to stay fixed to maturity.`
                : " — before the lock ends, so its yield is counted only to maturity."}
            </li>
          )}
          <li>{o.note}</li>
        </ul>

        <div className="card-actions mt-auto pt-2 grid grid-cols-2 gap-2">
          <a
            href={o.url}
            target="_blank"
            rel="noopener noreferrer"
            data-analytics="carry_get_asset"
            className="btn btn-sm btn-outline max-lg:min-h-11! max-lg:text-sm!"
          >
            Get asset ↗
          </a>
          <Link
            href={lockHref}
            {...marketClickAttrs(lockMarket, "carry_lock")}
            className="btn btn-sm btn-success max-lg:min-h-11! max-lg:text-sm!"
          >
            {LOCK_LABEL}
          </Link>
        </div>
      </div>
    </div>
  );
};
