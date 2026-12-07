"use client";

import Link from "next/link";
import type { NextPage } from "next";
import { useAccount, useSwitchChain } from "wagmi";
import { InfoTip } from "~~/components/InfoTip";
import { TermSegmentedControl } from "~~/components/TermSegmentedControl";
import { CarryCard, pct } from "~~/components/carry/CarryCard";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { CARRY_CHAIN_ID, isLoanTerm, useCarryOpportunities, wadToPct } from "~~/hooks/useCarryOpportunities";
import { useGlobalState } from "~~/services/store/store";
import { marketLabel, useMarketPick, useMarketViewed } from "~~/utils/analytics";
import { FixRateMarketGroup, formatRateSourceLabel, useCurrentVariableRate } from "~~/utils/fixRate";
import { getTargetNetworks } from "~~/utils/scaffold-eth";
import { formatSwapTerm } from "~~/utils/swapMarkets";

const PAGE_SUBTITLE =
  "Every trade below borrows stablecoins at today's Kairos fixed rate and puts them into an asset that pays more. Yields are live. Trades that don't clear the fixed rate are hidden.";

/**
 * Risk disclosure for /carry. Deliberately always visible (not collapsed) and placed after the trade
 * cards: the page presents specific third-party assets alongside modeled returns, so the limits of
 * those figures and of Kairos's role must be conspicuous. Controlling terms live at /terms.
 */
const CarryDisclaimer = () => (
  <section
    aria-labelledby="carry-disclaimer-heading"
    className="mt-10 border-t border-base-300 pt-8 max-w-4xl text-xs leading-relaxed text-base-content/60 max-lg:text-[13px]"
  >
    <h2 id="carry-disclaimer-heading" className="font-mono text-xs uppercase tracking-widest text-base-content/70">
      Important information — please read
    </h2>
    <div className="mt-3">
      <CarryDisclaimerBody />
    </div>
  </section>
);

const CarryDisclaimerBody = () => (
  <>
    <p>
      This page is provided for general informational and educational purposes only. Nothing on it is, or should be
      construed as, investment, financial, legal, tax or accounting advice, a recommendation or endorsement of any
      asset, protocol or strategy, or an offer or solicitation to buy, sell or hold any asset or to enter into any
      transaction. The trades shown are generated automatically from public data and do not take into account your
      objectives, financial situation, jurisdiction or risk tolerance. Kairos Labs, Inc. (&quot;Kairos&quot;) does not
      act as your broker, adviser or fiduciary.
    </p>

    <ul className="mt-3 list-disc pl-5 space-y-2">
      <li>
        <span className="font-semibold text-base-content/70">No guarantee of profit.</span> &quot;Profitable&quot; means
        only that, at the moment of calculation, a modeled yield exceeded a modeled borrow cost. It is not a prediction
        or promise of any return. Carry can narrow, disappear or turn negative at any time, including after you enter a
        position. You can lose some or all of the capital you commit.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">Rates and quotes change.</span> Fixed-rate quotes are
        estimates that update with market conditions and are final only if and when your transaction executes on-chain,
        subject to slippage limits. Asset yields shown are variable unless labelled fixed, may be annualized from short
        periods, and past or current yields are not indicative of future results.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">A lock hedges the borrow rate only.</span> A Kairos swap
        offsets changes in the reference borrow rate over its term. It does not protect against changes in the price,
        yield, liquidity, redemption terms or solvency of the asset you buy; stablecoin depegs; liquidation of your loan
        on the lending venue; differences between your loan and the swap&apos;s reference rate, notional or term; or the
        cost of rolling or exiting early. Swap collateral can be liquidated if rates move against the position before
        expiry, and your maximum loss on the swap is the collateral you post.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">Third-party data and protocols.</span> Yields, TVL and
        maturities come from third-party sources (including DefiLlama, Pendle and Hyperliquid) and may be delayed,
        incomplete or inaccurate; Kairos does not verify them. The assets, issuers, lending venues and exchanges shown
        are independent third parties that are not affiliated with, endorsed by or controlled by Kairos, and their
        inclusion is not a recommendation. External links leave this site; your use of any third-party service is
        governed by its own terms, and you are solely responsible for your dealings with it.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">Protocol and technology risk.</span> Using smart contracts,
        oracles, bridges and blockchains involves risks including software defects, exploits, oracle failure, network
        congestion, governance changes and the permanent loss of funds. Transactions are irreversible.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">Eligibility and restrictions.</span> Some assets shown
        (including tokenized funds, securities and real-world assets) are available only to eligible, verified or
        non-U.S. persons, and may be restricted or prohibited where you live. Neither Kairos&apos;s services nor the
        assets shown are offered in any jurisdiction where doing so would be unlawful. You are responsible for
        determining whether you may lawfully acquire, hold and trade any asset and use any service.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">Taxes.</span> Borrowing, swapping, holding and disposing of
        digital assets may have tax consequences. Consult your own tax adviser.
      </li>
      <li>
        <span className="font-semibold text-base-content/70">Do your own research.</span> Evaluate every asset, protocol
        and transaction independently, and consult qualified professional advisers before acting. Do not commit funds
        you cannot afford to lose.
      </li>
    </ul>

    <p className="mt-4">
      Information is provided &quot;as is&quot; and &quot;as available&quot;, without warranty of any kind, and may be
      changed or withdrawn without notice. To the fullest extent permitted by law, Kairos disclaims all liability for
      any loss arising from reliance on this page. Your use of Kairos is governed by the{" "}
      <Link href="/terms" target="_blank" className="link link-primary">
        Terms of Service
      </Link>
      , including the sections on DeFi protocols, disclosures and disclaimers, and limitation of liability, and by the{" "}
      <Link href="/privacy" target="_blank" className="link link-primary">
        Privacy Policy
      </Link>
      . If anything on this page conflicts with the Terms of Service, the Terms of Service control.
    </p>
  </>
);

const CarryPage: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const {
    onCarryChain,
    groupsLoading,
    yields,
    yieldsLoading,
    yieldsError,
    symbols,
    symbolsLoading,
    usdGroups,
    groupKey,
    setGroupKey,
    marketId,
    setMarketId,
    notionalInput,
    setNotionalInput,
    group,
    loanOptions,
    option,
    tokenSymbol,
    quote,
    notional,
    fixedPct,
    feePct,
    borrowPct,
    quoteBlocked,
    quoteStalled,
    profitable,
    hiddenCount,
    lockHref,
    lockMarket,
  } = useCarryOpportunities();

  // Network switch, same pattern as MarketNetworkFilter: move the wallet when connected, else the
  // browse network. Hidden when mainnet isn't an enabled network for this build.
  const { isConnected } = useAccount();
  const { switchChain } = useSwitchChain();
  const setTargetNetwork = useGlobalState(state => state.setTargetNetwork);
  const carryNetwork = getTargetNetworks().find(n => n.id === CARRY_CHAIN_ID);
  const switchToCarryChain = () => {
    if (!carryNetwork) return;
    if (isConnected && switchChain) switchChain({ chainId: carryNetwork.id });
    else setTargetNetwork(carryNetwork);
  };

  // "Market Selected" for a pick by hand, with the market it lands on: like useCarryOpportunities' default, a
  // rate source keeps the current term's market when it offers it, else takes its longest. Never called for the
  // defaults.
  const pickMarket = useMarketPick();
  const trackMarketPick = (pickedGroup: FixRateMarketGroup | undefined, pickedMarketId = marketId) => {
    const options = (pickedGroup?.options ?? []).filter(isLoanTerm);
    const picked = options.find(o => o.marketId === pickedMarketId) ?? options[options.length - 1];
    if (!pickedGroup || !picked || picked.marketId === marketId) return;
    pickMarket(
      marketLabel(symbols[pickedGroup.swapToken.toLowerCase()], picked.swapTermSeconds, picked.market.rateType),
    );
  };

  const { variableRateWad } = useCurrentVariableRate(option?.marketId);
  useMarketViewed(lockMarket);

  return (
    <div>
      {/* ── Hero + funding leg ── */}
      <section className="relative overflow-hidden border-b border-base-300">
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-success/10 via-transparent to-primary/5" />
        {/* Below md the funding-leg card (the page's main control) comes before the explainer steps. */}
        <div className="relative container mx-auto px-4 pt-3 pb-12 lg:pt-12 max-w-6xl max-md:flex max-md:flex-col">
          {/* Below lg the page opens on an iOS large title; the pitch hero is desktop-only. */}
          <SectionHeader title="Carry trades" subtitle={PAGE_SUBTITLE} className="lg:hidden" />
          <span className="badge badge-outline badge-success mb-4 md:mb-5 font-mono uppercase tracking-widest max-lg:hidden">
            Carry trades
          </span>
          <h1 className="text-4xl md:text-5xl font-bold leading-[1.08] tracking-tight max-w-3xl max-lg:hidden">
            Borrow fixed. Earn more. <span className="text-success">Keep the spread.</span>
          </h1>
          <p className="pt-3 md:pt-5 text-base md:text-lg text-base-content/70 max-w-2xl max-lg:hidden">
            {PAGE_SUBTITLE}
          </p>

          <ol className="mt-8 grid md:grid-cols-3 gap-4 md:gap-6 max-w-4xl text-sm max-md:order-last">
            {[
              [
                "Borrow",
                "Borrow USDC or USDT from Aave V3 or USDC from Morpho Blue, or use a variable-rate loan you already hold there.",
              ],
              [
                "Fix the borrow rate",
                "Kairos fixes that loan's rate for the term. On Aave, Borrow Fixed opens the loan and fixes it in one transaction.",
              ],
              [
                "Deploy into yield",
                "Use the borrowed funds to buy an asset from the trades below that yields more than your fixed borrowing cost. Trades labelled Fixed yield lock in the spread for the term.",
              ],
            ].map(([title, body], i) => (
              <li key={title} className="border-t-2 border-success/50 pt-3">
                <p className="font-mono text-xs text-base-content/50">0{i + 1}</p>
                <p className="font-semibold">{title}</p>
                <p className="text-base-content/70 mt-1">{body}</p>
              </li>
            ))}
          </ol>

          <div className="card bg-base-200 border border-primary/25 mt-8 md:mt-10">
            <div className="card-body gap-4">
              <p className="font-mono text-xs uppercase tracking-widest text-base-content/60 max-lg:[font-family:var(--font-dm-sans),sans-serif]! max-lg:text-[17px] max-lg:font-semibold max-lg:normal-case max-lg:tracking-normal max-lg:text-base-content">
                Funding leg
              </p>
              {groupsLoading || (onCarryChain && symbolsLoading) ? (
                <LoadingState size="compact" />
              ) : !onCarryChain ? (
                <div className="flex flex-wrap items-center gap-4">
                  <p className="text-sm text-base-content/70">
                    Carry trades are priced on Ethereum mainnet. {targetNetwork.name} markets are for testing.
                  </p>
                  {carryNetwork && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary max-lg:min-h-11! max-lg:w-full"
                      onClick={switchToCarryChain}
                    >
                      Switch to Ethereum
                    </button>
                  )}
                </div>
              ) : usdGroups.length === 0 ? (
                <p className="text-sm text-base-content/60">No stablecoin fixed-rate markets on Ethereum yet.</p>
              ) : (
                <div className="grid md:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] gap-4 items-end">
                  <div className="form-control">
                    <label className="label">
                      <span className="label-text">Borrow amount</span>
                    </label>
                    <LocaleNumberInput
                      className="input input-bordered w-full font-mono"
                      value={notionalInput}
                      onValueChange={setNotionalInput}
                      maxDecimals={2}
                      enterKeyHint="done"
                      autoComplete="off"
                      aria-label="Borrow amount"
                    />
                  </div>
                  <div className="form-control">
                    <label className="label">
                      <span className="label-text">Borrow rate to lock</span>
                    </label>
                    <select
                      className="select select-bordered w-full"
                      aria-label="Borrow rate to lock"
                      value={groupKey ?? ""}
                      onChange={e => {
                        setGroupKey(e.target.value);
                        trackMarketPick(usdGroups.find(g => g.key === e.target.value));
                      }}
                    >
                      {usdGroups.map(g => (
                        <option key={g.key} value={g.key}>
                          {formatRateSourceLabel(g.description, symbols[g.swapToken.toLowerCase()])}
                        </option>
                      ))}
                    </select>
                  </div>
                  <TermSegmentedControl
                    ariaLabel="Lock term"
                    options={loanOptions.map(o => ({
                      value: o.marketId,
                      label: formatSwapTerm(o.swapTermSeconds),
                    }))}
                    value={marketId}
                    onChange={id => {
                      setMarketId(id);
                      trackMarketPick(group, id);
                    }}
                  />
                </div>
              )}
              <div className="flex flex-wrap gap-x-8 gap-y-1 font-mono text-sm">
                <span>
                  Borrow cost:{" "}
                  <span className="text-primary font-semibold">{borrowPct !== undefined ? pct(borrowPct) : "…"}</span>
                  <InfoTip width="w-72">
                    Live Kairos fixed rate for this amount and term (base rate, utilization fee and risk premium) plus
                    the upfront protocol fee, annualized. Every card below is priced against it.
                  </InfoTip>
                </span>
                {fixedPct !== undefined && feePct !== undefined && (
                  <span className="text-base-content/60">
                    {pct(fixedPct)} fixed + {pct(feePct)} fee
                  </span>
                )}
                {variableRateWad !== undefined && (
                  <span className="text-base-content/60">
                    Variable today: <span className="text-warning">{pct(wadToPct(variableRateWad)!)}</span>
                  </span>
                )}
                {quote.exceedsLiquidity && <span className="text-error">Amount exceeds available liquidity</span>}
                {quote.belowMinimum && <span className="text-error">Amount is below the market minimum</span>}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── Live trades ── */}
      <section className="container mx-auto px-4 py-12 max-w-6xl">
        {!onCarryChain ? null : !(notional > 0) ? (
          <EmptyState title="Enter a borrow amount" subtitle="Trades are priced on the fixed rate for that amount." />
        ) : quoteBlocked ? (
          <EmptyState
            title={quote.exceedsLiquidity ? "Amount exceeds available liquidity" : "Amount below the market minimum"}
            subtitle="A lock this size can't be opened on this term. Change the amount or the term to see trades."
          />
        ) : yieldsError ? (
          <EmptyState title="Live yields are unavailable" subtitle="Try again in a few minutes." />
        ) : quoteStalled ? (
          <EmptyState title="Fixed-rate quote unavailable" subtitle="Try another term, or check back shortly." />
        ) : yieldsLoading || groupsLoading || symbolsLoading || (usdGroups.length > 0 && borrowPct === undefined) ? (
          <LoadingState size="compact" />
        ) : usdGroups.length === 0 ? (
          <EmptyState
            title="No stablecoin fixed-rate markets on Ethereum yet"
            subtitle="Carry trades appear once a USDC or USDT market is live."
          />
        ) : borrowPct === undefined || !option ? (
          <EmptyState title="No fixed rate to price against" subtitle="Try a smaller borrow amount." />
        ) : profitable.length === 0 ? (
          <EmptyState
            title="No profitable carry at this fixed rate"
            subtitle="Every yield we track pays less than the rate to lock right now. Try a shorter term or check back later."
          />
        ) : (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-6">
              <h2 className="text-2xl font-bold tracking-tight">
                {profitable.length} profitable trade{profitable.length === 1 ? "" : "s"}
              </h2>
              {hiddenCount > 0 && (
                <p className="text-sm text-base-content/60">
                  {hiddenCount} more don&apos;t clear the {pct(borrowPct)} borrow cost and are hidden.
                </p>
              )}
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              {profitable.map(({ o, carryPct }) => (
                <CarryCard
                  key={o.id}
                  o={o}
                  borrowPct={borrowPct}
                  carryPct={carryPct}
                  notional={notional}
                  tokenSymbol={tokenSymbol}
                  termSeconds={option.swapTermSeconds}
                  lockHref={lockHref}
                  lockMarket={lockMarket}
                />
              ))}
            </div>
          </>
        )}

        <p className="mt-10 text-xs text-base-content/50 max-w-3xl">
          <span className="font-semibold">How these figures are calculated.</span> Yields from DefiLlama, Pendle and
          Hyperliquid
          {yields ? `, updated ${new Date(yields.updatedAt).toLocaleTimeString()}` : ""}
          {yields?.failedSources.length ? ` (${yields.failedSources.join(", ")} unavailable)` : ""}. Carry is priced on
          base yield only, over one lock term (compounded APYs converted to their return over the term), net of the
          protocol fee but before the collateral posted for the lock. Fixed-yield tokens count only until maturity.
          Basis-trade yields ignore the perp margin, and a card&apos;s asset may be a different dollar than the one you
          borrow (e.g. USDT vs USDC). The lock covers the borrow only — the asset&apos;s price, yield, liquidity and
          issuer risks stay with you.
        </p>

        <CarryDisclaimer />
      </section>
    </div>
  );
};

export default CarryPage;
