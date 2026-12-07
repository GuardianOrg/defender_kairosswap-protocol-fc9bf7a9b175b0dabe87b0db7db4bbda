"use client";

import Link from "next/link";
import { type RateLabel, RateName, rateLabelText } from "./shared";
import { ROW_HEADER } from "~~/components/landing/ratesBoard/RatesBoardParts";
import { termLabel } from "~~/components/trade/labels";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import { type LegReading, formatRatePct, tenorShortLabel } from "~~/utils/referenceRates";

/** One rate's row: its newest reference reading, and per tenor its BUY_FIXED market and newest fixed reading. */
export type RateMapRow = {
  key: string;
  label: RateLabel;
  reference: LegReading | undefined;
  cells: ReadonlyMap<number, { marketId: string; fixed: LegReading | undefined }>;
};

const UTC_TIME = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

/** Links here opt out of Aurora's global accent `a` rule via `list-row-press`, as on the homepage rates board. */
const RATE_LINK =
  "list-row-press inline-flex min-h-11 items-center justify-end rounded-lg px-2 -mr-2 font-mono font-semibold tabular-nums text-base-content transition-colors hover:bg-base-content/[0.06] hover:text-primary md:min-h-9";

const Skeleton = () => <span className="skeleton ml-auto block h-4 w-12" aria-hidden="true" />;

/**
 * Every rate by every tenor, the newest reading of each: the table twin of the charts. The selected tenor's column is
 * tinted (a `<col>` background under transparent cells) and every column header picks its tenor. A cell with no
 * market, or no reading in the last few hours, stays empty: a number is never made up or carried over.
 */
export const RateMap = ({
  rows,
  tenors,
  selected,
  onSelect,
  loading,
  asOf,
}: {
  rows: readonly RateMapRow[];
  tenors: readonly number[];
  selected: number | undefined;
  onSelect: (termSec: number) => void;
  loading: boolean;
  /** Newest reading on the map, unix seconds. */
  asOf: number | undefined;
}) => {
  const marketHref = useMarketHref();
  return (
    <div>
      <div className="card table-card">
        <div className="card-body overflow-x-auto p-0">
          {/* Cells link one by one, so the row-wide hover tint Aurora gives table rows would mislead. */}
          <table className="table [&_td]:bg-transparent!">
            <caption className="sr-only">
              Newest fixed rate of every market by tenor, and the floating reference rate each settles on
            </caption>
            <colgroup>
              <col />
              <col />
              {tenors.map(t => (
                <col key={t} className={t === selected ? "bg-primary/[0.07]" : undefined} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="rate-map-pin">
                  Market
                </th>
                <th scope="col" className="text-right">
                  Reference
                </th>
                {tenors.map(t => (
                  <th key={t} scope="col" className="p-1! text-right">
                    <button
                      type="button"
                      aria-pressed={t === selected}
                      aria-label={`Chart ${termLabel(t)} rates`}
                      onClick={() => onSelect(t)}
                      className={`inline-flex min-h-11 items-center rounded-lg px-3 font-mono uppercase tracking-wider transition-colors hover:bg-base-content/[0.06] focus-visible:outline-2 focus-visible:outline-primary md:min-h-9 ${
                        t === selected ? "text-primary" : ""
                      }`}
                    >
                      {tenorShortLabel(t)}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={row.key}>
                  <th scope="row" className={`${ROW_HEADER} min-w-36 rate-map-pin sm:min-w-48`}>
                    <RateName label={row.label} iconClassName="max-sm:hidden" />
                  </th>
                  <td className="cell-num text-base-content/70">
                    {row.reference ? formatRatePct(row.reference.pct) : loading ? <Skeleton /> : null}
                  </td>
                  {tenors.map((t, c) => {
                    const cell = row.cells.get(t);
                    if (!cell) return <td key={t} />;
                    return (
                      <td key={t} className="cell-num">
                        {cell.fixed ? (
                          <Link
                            href={marketHref(cell.marketId)}
                            prefetch={false}
                            className={RATE_LINK}
                            aria-label={`${rateLabelText(row.label)} ${termLabel(t)} fixed rate ${formatRatePct(
                              cell.fixed.pct,
                            )}. Open market`}
                            {...marketClickAttrs(
                              marketLabel(row.label.symbol, t, 0),
                              "reference_rates",
                              r * tenors.length + c + 1,
                            )}
                          >
                            {formatRatePct(cell.fixed.pct)}
                          </Link>
                        ) : loading ? (
                          <Skeleton />
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <p className="m-0 mt-3 text-xs leading-relaxed text-base-content/60">
        Newest hourly readings
        {asOf !== undefined ? <span className="tabular-nums">, as of {UTC_TIME.format(asOf * 1000)} UTC</span> : null}.
        Reference is the floating rate a market settles on; each tenor column is the fixed rate that market quotes. Pick
        a tenor to chart it, or a rate to open its market.
      </p>
    </div>
  );
};
