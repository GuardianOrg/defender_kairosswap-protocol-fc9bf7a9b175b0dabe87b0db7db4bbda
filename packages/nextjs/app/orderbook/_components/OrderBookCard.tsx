import { useEffect, useRef, useState } from "react";
import type { Fill } from "./useSeriesFills";
import { useAccount } from "wagmi";
import { ArrowUpRightIcon } from "@heroicons/react/20/solid";
import { InfoTip } from "~~/components/InfoTip";
import type { BookProfile } from "~~/utils/orderBooks";
import { Level, Side, formatRate, formatUsdc } from "~~/utils/rateOrderBook";
import { getBlockExplorerTxLink } from "~~/utils/scaffold-eth";

/** Prices shown either side of the middle of the book. */
const ROWS = 8;
/** Most recent trades shown. */
const TRADES = 50;

type Props = {
  asks: Level[];
  bids: Level[];
  /** Live (unexpired) notional resting on each side, everyone's orders included. */
  askLiquidity: bigint;
  bidLiquidity: bigint;
  /** Fixed rate at a tick (WAD per year), once the book has loaded. */
  tickRate: ((tick: number) => bigint) | undefined;
  /** The floating rate right now (WAD per year), marked where it falls in the ladder. */
  currentRate: bigint | undefined;
  profile: BookProfile;
  onPick: (side: Side, tick: number) => void;
  /** The series' fills, oldest first. */
  fills: Fill[];
  chainId: number;
  /** Changes (a new number) each time the page asks to show the connected wallet's trades. */
  showMyTrades?: number;
};

/** One price in the book: what rests there, and the running total from the best price to it. */
type Rung = { tick: number; side: Side; available: bigint; total: bigint };

type Flash = { dir: "up" | "down"; n: number };

/**
 * Each key's latest change since the book first loaded: which way it moved and how many times, so a
 * flash keyed by the count plays once per change. A key that appears counts as up. Re-rendering the
 * same values changes nothing, so a double render (StrictMode) flashes once.
 */
const useFlashes = (entries: [string, bigint][]) => {
  const seen = useRef<Map<string, bigint> | null>(null);
  const flashes = useRef(new Map<string, Flash>());
  // Seed on the first non-empty book, so loading it doesn't flash every row.
  if (seen.current === null) {
    if (entries.length > 0) seen.current = new Map(entries);
    return flashes.current;
  }
  const present = new Set<string>();
  for (const [key, value] of entries) {
    present.add(key);
    const prev = seen.current.get(key);
    if (prev === value) continue;
    const n = (flashes.current.get(key)?.n ?? 0) + 1;
    flashes.current.set(key, { dir: prev === undefined || value > prev ? "up" : "down", n });
    seen.current.set(key, value);
  }
  for (const key of seen.current.keys()) if (!present.has(key)) seen.current.delete(key);
  return flashes.current;
};

/** A row-sized overlay that plays a flash once when it mounts. */
const FlashOverlay = ({ dir }: { dir: Flash["dir"] }) => (
  <span
    aria-hidden
    className={`pointer-events-none absolute inset-0 rounded-md ${dir === "up" ? "ob-flash-up" : "ob-flash-down"}`}
  />
);

/**
 * Depth on both sides, offers above the spread and bids below: each price's resting notional and the
 * running total from the best price to it (what a take up to that rate could fill). Clicking a price
 * fills the ticket. The Trades tab lists the series' latest fills, everyone's or the connected wallet's.
 */
export const OrderBookCard = ({
  asks,
  bids,
  askLiquidity,
  bidLiquidity,
  tickRate,
  currentRate,
  profile,
  onPick,
  fills,
  chainId,
  showMyTrades,
}: Props) => {
  const [tab, setTab] = useState<"book" | "trades">("book");
  const [view, setView] = useState<TradesView>("all");
  const cardRef = useRef<HTMLDivElement>(null);
  // "See my trades" from the position card: the Trades tab, on Mine, scrolled into view.
  const [shownRequest, setShownRequest] = useState(showMyTrades);
  if (showMyTrades !== shownRequest) {
    setShownRequest(showMyTrades);
    setTab("trades");
    setView("mine");
  }
  useEffect(() => {
    if (showMyTrades) cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [showMyTrades]);
  const bestAsk = asks[0];
  const bestBid = bids[0];
  const spreadBp =
    bestAsk && bestBid && tickRate ? (Number(tickRate(bestAsk.tick) - tickRate(bestBid.tick)) / 1e14).toFixed(1) : null;

  // Running totals outward from the best price on each side.
  const withTotals = (levels: Level[], side: Side) => {
    let total = 0n;
    return levels.slice(0, ROWS).map(l => {
      total += l.total;
      return { tick: l.tick, side, available: l.total, total };
    });
  };
  const above = withTotals(asks, Side.PAY_FIXED).reverse(); // highest rate at the top
  const below = withTotals(bids, Side.RECEIVE_FIXED);
  const maxAvailable = [...above, ...below].reduce((m, r) => (r.available > m ? r.available : m), 1n);
  const rungKey = (r: { side: Side; tick: number }) => `${r.side}-${r.tick}`;
  const flashes = useFlashes([...above, ...below].map(r => [rungKey(r), r.available]));

  // The current-rate line sits before the first price (top to bottom) below it: among the offers,
  // under the spread, or among the bids.
  const marker =
    currentRate !== undefined && tickRate ? <RateMarker key="now" profile={profile} rate={currentRate} /> : null;
  const isBelow = (r: Rung) => tickRate!(r.tick) < currentRate!;
  const aboveAt = marker ? above.findIndex(isBelow) : -1;
  const belowFirst = marker && aboveAt === -1 ? below.findIndex(isBelow) : -1;
  const inSpread = !!marker && aboveAt === -1 && (belowFirst === 0 || below.length === 0);
  const belowAt = !marker || aboveAt !== -1 || inSpread ? -1 : belowFirst === -1 ? below.length : belowFirst;
  const withMarker = (rungs: Rung[], at: number) => [
    ...rungs.flatMap((r, i) => (i === at ? [marker, row(r)] : [row(r)])),
    ...(at === rungs.length ? [marker] : []),
  ];

  const row = (r: Rung) => {
    const flash = flashes.get(rungKey(r));
    return (
      <button
        key={rungKey(r)}
        type="button"
        onClick={() => onPick(r.side, r.tick)}
        aria-label={`${r.side === Side.PAY_FIXED ? "Pay" : "Receive"} fixed at ${tickRate ? formatRate(tickRate(r.tick)) : ""}`}
        className="group relative grid w-full grid-cols-3 items-center px-3 py-1.5 tabular-nums text-sm rounded-md hover:bg-base-content/5 transition-colors"
      >
        {flash && <FlashOverlay key={`flash-${flash.n}`} dir={flash.dir} />}
        <span
          className={`absolute inset-y-0.5 right-0 rounded-md transition-[width] duration-500 ease-out motion-reduce:transition-none ${
            r.side === Side.PAY_FIXED ? "bg-error/10" : "bg-success/10"
          }`}
          style={{ width: `${Number((r.available * 1000n) / maxAvailable) / 10}%` }}
        />
        {/* Exchange colours: offers red, bids green. */}
        <span
          className={`relative flex items-center gap-2 text-left ${r.side === Side.PAY_FIXED ? "text-error" : "text-success"}`}
        >
          {tickRate ? formatRate(tickRate(r.tick)) : "—"}
          {/* What clicking does, shown on hover or keyboard focus where the rate column has room for it. */}
          <span
            className={`hidden whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium @min-[32rem]:group-hover:inline @min-[32rem]:group-focus-visible:inline ${
              r.side === Side.PAY_FIXED ? "bg-error/20 text-error" : "bg-success/20 text-success"
            }`}
          >
            {r.side === Side.PAY_FIXED ? "Pay fixed →" : "Receive fixed →"}
          </span>
        </span>
        <span className="relative text-right text-base-content/80">{formatUsdc(r.available, 0)}</span>
        <span className="relative text-right text-base-content/60">{formatUsdc(r.total, 0)}</span>
      </button>
    );
  };

  return (
    <div ref={cardRef} className="card h-full bg-base-200 border border-base-content/10">
      <div className="card-body p-5 gap-3 @container">
        <div role="tablist" aria-label="Order book view" className="tabs tabs-boxed w-full">
          {(["book", "trades"] as const).map(t => (
            <button
              key={t}
              type="button"
              role="tab"
              className={`tab flex-1 justify-center ${tab === t ? "tab-active" : ""}`}
              aria-selected={tab === t}
              onClick={() => setTab(t)}
            >
              {t === "book" ? "Order Book" : "Trades"}
            </button>
          ))}
        </div>

        {tab === "trades" ? (
          <Trades fills={fills} tickRate={tickRate} chainId={chainId} view={view} onViewChange={setView} />
        ) : (
          <>
            <div className="grid grid-cols-3 px-3 tabular-nums text-[11px] uppercase tracking-wider text-base-content/50">
              <span>Fixed rate</span>
              <span className="text-right">Available</span>
              <span className="inline-flex items-center justify-end gap-1">
                Total
                <InfoTip width="w-64" align="right">
                  Running total from the best price to this one: how much a trade up to this rate could fill.
                </InfoTip>
              </span>
            </div>

            <div>
              <SideHeader label="Offers · receive fixed (short)" available={askLiquidity} />
              {above.length ? withMarker(above, aboveAt) : <Empty />}
            </div>

            <div className="flex items-center justify-between rounded-md border border-base-content/10 px-3 py-2 tabular-nums text-xs">
              <span className="text-base-content/60">Spread</span>
              <span>{spreadBp === null ? "—" : `${spreadBp} bp`}</span>
            </div>
            {inSpread && marker}

            <div>
              <SideHeader label="Bids · pay fixed (long)" available={bidLiquidity} />
              {below.length ? withMarker(below, belowAt) : <Empty />}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

/** A labelled line across the ladder at the floating rate right now. */
const RateMarker = ({ profile, rate }: { profile: BookProfile; rate: bigint }) => (
  <div className="flex items-center gap-2 px-3 py-1 tabular-nums text-[11px] text-primary">
    <span className="h-px flex-1 bg-primary/40" />
    <span className="inline-flex items-center gap-1">
      {profile.short} now {formatRate(rate, 3)}
      <InfoTip width="w-64">
        {profile.kind === "funding"
          ? `${profile.rate} for the last hour reported, annualized.`
          : `${profile.rate} right now.`}{" "}
        Offers below it are cheap to pay fixed against, and bids above it pay you more than today&apos;s rate to receive
        fixed, if the rate holds. It moves, so treat it as a guide.
      </InfoTip>
    </span>
    <span className="h-px flex-1 bg-primary/40" />
  </div>
);

const SideHeader = ({ label, available }: { label: string; available: bigint }) => (
  <div className="flex items-baseline justify-between gap-2 px-3 pb-1 tabular-nums text-[11px] uppercase tracking-widest text-base-content/50">
    <span>{label}</span>
    <span className="normal-case tracking-normal">{formatUsdc(available, 0)} available</span>
  </div>
);

const Empty = () => <p className="px-3 py-2 text-sm text-base-content/50">No resting orders</p>;

/**
 * The latest fills, newest first: everyone's, or with a wallet connected, just its own. Everyone's are
 * coloured by the taker's side, the book's colours: green where the taker paid fixed (lifted an offer),
 * red where it received fixed (hit a bid). Your own show the side you took, whether you made or took the
 * trade, in the same colours. A trade that lands while the tab is open flashes in its colour. The arrow
 * opens the fill's transaction in the chain's explorer (none on a local chain).
 */
type TradesView = "all" | "mine";

const Trades = ({
  fills,
  tickRate,
  chainId,
  view,
  onViewChange: setView,
}: {
  fills: Fill[];
  tickRate: ((tick: number) => bigint) | undefined;
  chainId: number;
  view: TradesView;
  onViewChange: (view: TradesView) => void;
}) => {
  const { address } = useAccount();
  const me = address?.toLowerCase();
  const mine = view === "mine" && !!me;
  // Trades already listed when the tab opened don't flash.
  const listed = useRef<Set<string> | null>(null);
  if (listed.current === null) listed.current = new Set(fills.map(f => f.id));
  const shown = mine ? fills.filter(f => f.maker.toLowerCase() === me || f.taker.toLowerCase() === me) : fills;
  const recent = shown.slice(-TRADES).reverse();
  const explorer = (hash: string) => getBlockExplorerTxLink(chainId, hash);
  const columns = mine
    ? "grid grid-cols-[auto_1fr_1fr_1fr_1.25rem] items-center gap-x-2 px-3"
    : "grid grid-cols-[1fr_1fr_1fr_1.25rem] items-center gap-x-2 px-3";
  return (
    <div>
      {me && (
        <div className="join mb-2 flex justify-end">
          {(["all", "mine"] as const).map(v => (
            <button
              key={v}
              type="button"
              className={`btn btn-xs join-item ${view === v ? "btn-active" : "btn-ghost"}`}
              aria-pressed={view === v}
              onClick={() => setView(v)}
            >
              {v === "all" ? "All" : "Mine"}
            </button>
          ))}
        </div>
      )}
      <div className={`${columns} pb-1 tabular-nums text-[11px] uppercase tracking-wider text-base-content/50`}>
        {mine && <span>You</span>}
        <span>Rate</span>
        <span className="text-right">Size</span>
        <span className="text-right">Time</span>
        <span />
      </div>
      {recent.length === 0 ? (
        <p className="px-3 py-2 text-sm text-base-content/50">
          {mine ? "You haven't traded in this series yet" : "No trades in this series yet"}
        </p>
      ) : (
        <div className="max-h-[34rem] overflow-y-auto">
          {recent.map(f => {
            const takerPaid = f.makerSide === Side.RECEIVE_FIXED;
            // Your side: a maker's is its order's side, a taker's the other one.
            const youPaid = f.maker.toLowerCase() === me ? f.makerSide === Side.PAY_FIXED : takerPaid;
            const paid = mine ? youPaid : takerPaid;
            return (
              <div key={f.id} className={`relative ${columns} py-1.5 tabular-nums text-sm`}>
                {!listed.current?.has(f.id) && <FlashOverlay dir={paid ? "up" : "down"} />}
                {mine && (
                  <span className={`relative text-xs ${paid ? "text-success" : "text-error"}`}>
                    {paid ? "Paid" : "Received"}
                  </span>
                )}
                <span
                  className={`relative ${paid ? "text-success" : "text-error"}`}
                  title={
                    mine
                      ? `You ${paid ? "paid" : "received"} fixed, as ${f.maker.toLowerCase() === me ? "maker" : "taker"}`
                      : takerPaid
                        ? "Taker paid fixed"
                        : "Taker received fixed"
                  }
                >
                  {tickRate ? formatRate(tickRate(f.tick)) : "—"}
                </span>
                <span className="relative text-right text-base-content/80">{formatUsdc(f.notional, 0)}</span>
                <span className="relative text-right text-base-content/60">
                  {f.time ? new Date(f.time * 1000).toLocaleTimeString("en-US", { hour12: false }) : "—"}
                </span>
                {explorer(f.txHash) ? (
                  <a
                    href={explorer(f.txHash)}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="View transaction"
                    className="relative justify-self-end text-base-content/50 transition-colors hover:text-primary"
                  >
                    <ArrowUpRightIcon className="h-4 w-4" />
                  </a>
                ) : (
                  <span />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
