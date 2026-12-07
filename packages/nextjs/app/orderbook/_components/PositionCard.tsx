import { ReactNode } from "react";
import { useUnclaimedSeries } from "./SettlementCard";
import { useBookWrite } from "./useBookWrite";
import { ScheduledBook } from "./useOrderBook";
import { encodeFunctionData } from "viem";
import { useAccount } from "wagmi";
import { InfoTip } from "~~/components/InfoTip";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { Side, WAD, YEAR, clamp, formatRate, formatSignedUsdc, formatUsdc, payoff } from "~~/utils/rateOrderBook";

/**
 * The account's position in the current series: which side, on how much at what average rate (from
 * its own fills), and the P&L it has accrued so far. "Close position" loads the closing take into the
 * ticket; without `onClose` (a retired book) the position runs to settlement. A live book with no
 * position shows the card empty, and so does one between series. "Claim funds" claims every finalized ended
 * series of this book with a payout, in one transaction.
 */
export const PositionCard = ({
  data,
  onClose,
  onShowTrades,
}: {
  data: ScheduledBook;
  onClose?: () => void;
  /** Opens the book card's trades on this wallet's own; offered once the wallet has traded in the series. */
  onShowTrades?: () => void;
}) => {
  const { address } = useAccount();
  const { series, account, index, math, expiry, now, fills, profile } = data;
  const { claimable, refetch: refetchClaims } = useUnclaimedSeries(data);
  const { send, pending } = useBookWrite(
    data.book,
    data.chainId,
    () => {
      refetchClaims();
      data.refetch();
    },
    { product: "orderbook", market: profile.title },
  );
  const claimTotal = claimable.reduce((sum, c) => sum + c.payout, 0n);
  const claimAll = () =>
    address &&
    send(
      "claim-all",
      "multicall",
      [
        claimable.map(c =>
          encodeFunctionData({ abi: RATE_ORDER_BOOK_ABI, functionName: "claim", args: [BigInt(c.expiry), address] }),
        ),
      ],
      { action: "claim" },
    );
  const heading = (
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-xl m-0">Your position</h2>
      {claimable.length > 0 && (
        <button
          type="button"
          className="btn btn-sm btn-primary max-lg:min-h-11!"
          disabled={!!pending}
          title={`${formatUsdc(claimTotal)} USDC from ${claimable.length} ended series of this book`}
          onClick={claimAll}
        >
          {pending === "claim-all" ? <span className="loading loading-spinner loading-xs" /> : "Claim funds"}
        </button>
      )}
    </div>
  );
  if (!address || !series) return null;
  // Between series a live book keeps the card, so its claims stay one click away.
  if (series.openedAt === 0n)
    return onClose ? (
      <div className="card bg-base-200 border border-base-content/10">
        <div className="card-body p-5 gap-3 text-sm">
          {heading}
          <p className="m-0 text-base-content/60">The next series opens shortly.</p>
        </div>
      </div>
    ) : null;
  if (!account || index === undefined || !math) return null;
  const { fixedCash, indexUnits: units } = account;
  if (units === 0n && fixedCash === 0n)
    // A retired book can't open one, so it shows nothing; a live one says where to start.
    return onClose ? (
      <div className="card bg-base-200 border border-base-content/10">
        <div className="card-body p-5 gap-3 text-sm">
          {heading}
          <p className="m-0 text-base-content/60">
            No position in this series yet. Fill or post an order from the ticket to open one.
          </p>
        </div>
      </div>
    ) : null;

  // This account's fills, each as the side it took: the maker's own side, or the taker's opposite.
  const me = address.toLowerCase();
  const mine = fills.flatMap(f => {
    const side =
      f.maker.toLowerCase() === me
        ? f.makerSide
        : f.taker.toLowerCase() === me
          ? f.makerSide === Side.PAY_FIXED
            ? Side.RECEIVE_FIXED
            : Side.PAY_FIXED
          : undefined;
    return side === undefined
      ? []
      : [{ side, notional: f.notional, rate: math.tickRate(f.tick), time: f.time, indexAtFill: f.indexAtFill }];
  });

  const paying = units > 0n;
  const side = paying ? Side.PAY_FIXED : Side.RECEIVE_FIXED;
  // Net amount on the current side, and the average rate of the fills that opened it.
  const opened = mine.filter(f => f.side === side);
  const net = mine.reduce((sum, f) => sum + (f.side === side ? f.notional : -f.notional), 0n);
  const openedNotional = opened.reduce((sum, f) => sum + f.notional, 0n);
  const avgRate =
    openedNotional > 0n ? opened.reduce((sum, f) => sum + f.notional * f.rate, 0n) / openedNotional : undefined;
  // The variable rate since entry, on a lending book: the opening fills' index growth to now over the time each has
  // run, weighted by size. A funding book's index only moves on the hourly reports, so it shows none.
  const heldTime =
    profile.kind === "funding"
      ? 0n
      : opened.reduce((sum, f) => sum + f.notional * BigInt(Math.max(0, now - f.time)), 0n);
  const sinceEntry =
    heldTime > 0n
      ? (opened.reduce((sum, f) => sum + (f.notional * (index - f.indexAtFill) * WAD) / f.indexAtFill, 0n) * YEAR) /
        heldTime
      : undefined;

  // Accrued so far: the floating leg's growth since each fill against the fixed rate over the time
  // that has passed. The account's payout at today's index counts every fill's whole fixed leg; adding
  // back the part still to come (each fill's rate over the time left) leaves only what has accrued.
  const tau = math.tau(now, expiry);
  const stillToCome = mine.reduce(
    (sum, f) => sum + ((f.side === Side.PAY_FIXED ? 1n : -1n) * f.notional * f.rate * tau) / (WAD * YEAR),
    0n,
  );
  // Bounded by what settlement can pay (the series' band, from today's index up): once the index runs past the band,
  // the mark would otherwise show more than the contract pays out.
  const { worst, best } = math.payoutRange(fixedCash, units, series, index);
  const accrued = clamp(payoff(fixedCash, units, index) + stillToCome, worst, best);
  const exposure = math.notionalOf(units, index);
  const tradingOpen = data.cutoff === undefined || now + data.cutoff < expiry;
  // Closed, as the ticket judges it: what's left is within 10 ppm of the size traded. On a lending book
  // a close leaves a sliver of units, since the index moves between the preview and the block.
  const traded = (s: Side) => mine.reduce((sum, f) => sum + (f.side === s ? f.notional : 0n), 0n);
  const largerSide = traded(Side.PAY_FIXED) > traded(Side.RECEIVE_FIXED) ? Side.PAY_FIXED : Side.RECEIVE_FIXED;
  const closed = units === 0n || exposure * 100_000n <= traded(largerSide);

  return (
    <div className="card bg-base-200 border border-base-content/10 overflow-visible!">
      <div className="card-body p-5 gap-3 tabular-nums text-sm">
        {heading}
        {closed ? (
          <LockedInRow amount={payoff(fixedCash, units, index)} />
        ) : (
          <>
            <Row label={paying ? "Paying fixed" : "Receiving fixed"} emphasis>
              {formatUsdc(net > 0n ? net : exposure, 0)} <Unit>USDC at</Unit>{" "}
              {avgRate !== undefined ? formatRate(avgRate) : "—"} <Unit>avg</Unit>
            </Row>
            {sinceEntry !== undefined && (
              <Row
                label={
                  <span className="inline-flex items-center gap-1">
                    Rate since entry
                    <InfoTip width="w-64">
                      {profile.rate} averaged since you opened this position, weighted by each trade&apos;s size and how
                      long it has run. Against your fixed rate it shows which way the position is going so far: paying
                      fixed gains while it runs above your rate, receiving fixed while it runs below.
                    </InfoTip>
                  </span>
                }
              >
                {formatRate(sinceEntry)}
              </Row>
            )}
            <Row
              label={
                <span className="inline-flex items-center gap-1">
                  Margin
                  <InfoTip width="w-64">
                    Collateral your position needs right now: its worst case inside the settlement band.{" "}
                    {profile.kind === "funding"
                      ? "Funding can fall as well as rise, so it stays the same until you trade,"
                      : "It only falls as the series runs,"}{" "}
                    and comes back to you when you close or settle.
                  </InfoTip>
                </span>
              }
            >
              {formatUsdc(math.requiredCollateral(fixedCash, units, series, index))} <Unit>USDC</Unit>
            </Row>
            <Row
              label={
                <span className="inline-flex items-center gap-1">
                  Accrued P&amp;L
                  <InfoTip width="w-64">
                    What your position has earned so far: {profile.rate} since each of your trades against the fixed
                    rate you agreed, over the time that has passed. Fees aside, it becomes your final result at
                    settlement (held inside the settlement band).
                  </InfoTip>
                </span>
              }
              emphasis
            >
              <span className={accrued > 0n ? "text-success" : undefined}>{formatSignedUsdc(accrued)}</span>{" "}
              <Unit>USDC</Unit>
            </Row>
            {tradingOpen && onClose && (
              <button type="button" className="btn btn-sm btn-outline w-full max-lg:min-h-11!" onClick={onClose}>
                Close position
              </button>
            )}
          </>
        )}
        {onShowTrades && mine.length > 0 && (
          <button
            type="button"
            className="link link-primary self-start text-sm no-underline hover:underline max-lg:min-h-11"
            onClick={onShowTrades}
          >
            See my trades
          </button>
        )}
      </div>
    </div>
  );
};

/** A closed position's result, which no longer depends on the rate. */
const LockedInRow = ({ amount }: { amount: bigint }) => (
  <Row
    label={
      <span className="inline-flex items-center gap-1">
        Closed: locked-in result
        <InfoTip width="w-64">
          Your trades in this series offset, so the result no longer depends on the rate. It is paid with your
          collateral when you claim after settlement; fees you paid are already out of your collateral.
        </InfoTip>
      </span>
    }
    emphasis
  >
    <span className={amount > 0n ? "text-success" : undefined}>{formatSignedUsdc(amount)}</span> <Unit>USDC</Unit>
  </Row>
);

const Row = ({ label, emphasis, children }: { label: ReactNode; emphasis?: boolean; children: ReactNode }) => (
  <div className="flex items-baseline justify-between gap-4">
    <span className="text-base-content/60">{label}</span>
    <span className={`text-right text-base-content ${emphasis ? "font-semibold" : "font-medium"}`}>{children}</span>
  </div>
);

const Unit = ({ children }: { children: ReactNode }) => (
  <span className="font-normal text-base-content/60">{children}</span>
);
