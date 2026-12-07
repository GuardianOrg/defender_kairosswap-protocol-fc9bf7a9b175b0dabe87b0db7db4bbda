import { InfoTip } from "~~/components/InfoTip";
import { formatRate, formatUsdc } from "~~/utils/rateOrderBook";

const TOP = 5;

type Props = {
  /** Notional traded at each tick this series. */
  traded: Map<number, bigint>;
  /** Fixed rate at a tick (WAD per year), once the book has loaded. */
  tickRate: ((tick: number) => bigint) | undefined;
  /** Puts a rate into the trade ticket. */
  onPickRate: (tick: number) => void;
};

/** The rates that have traded the most notional this series: where the market is agreeing on a price. */
export const MostTradedCard = ({ traded, tickRate, onPickRate }: Props) => {
  const all = [...traded.entries()];
  const total = all.reduce((sum, [, n]) => sum + n, 0n);
  const top = all.sort((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0)).slice(0, TOP);
  const busiest = top[0]?.[1] ?? 1n;

  return (
    <div className="card bg-base-200 border border-base-content/10 overflow-visible!">
      <div className="card-body p-5 gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-xl m-0 inline-flex items-center gap-1">
            Most traded
            <InfoTip width="w-64">
              Rates with the most notional traded so far in this series: where buyers and sellers are agreeing on a
              price. Click one to put it in the ticket.
            </InfoTip>
          </h2>
          {total > 0n && (
            <span className="tabular-nums text-xs text-base-content/60">{formatUsdc(total, 0)} USDC traded</span>
          )}
        </div>

        {top.length === 0 ? (
          <p className="m-0 text-sm text-base-content/50">No trades in this series yet.</p>
        ) : (
          <div className="space-y-1">
            {top.map(([tick, notional]) => (
              <button
                key={tick}
                type="button"
                onClick={() => onPickRate(tick)}
                className="relative grid w-full grid-cols-[5.5rem_1fr_3.5rem] items-center gap-3 rounded-md px-3 py-1.5 tabular-nums text-sm hover:bg-base-content/5 transition-colors"
              >
                <span className="text-left">{tickRate ? formatRate(tickRate(tick)) : "—"}</span>
                <span className="relative h-5">
                  <span
                    className="absolute inset-y-0 left-0 rounded-md bg-primary/15"
                    style={{ width: `${Number((notional * 1000n) / busiest) / 10}%` }}
                  />
                  <span className="relative flex h-full items-center pl-2 text-xs text-base-content/80">
                    {formatUsdc(notional, 0)}
                  </span>
                </span>
                <span className="text-right text-xs text-base-content/60">
                  {total > 0n ? `${Number((notional * 1000n) / total) / 10}%` : ""}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
