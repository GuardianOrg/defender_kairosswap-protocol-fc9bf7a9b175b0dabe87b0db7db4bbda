import { useEffect } from "react";
import Image from "next/image";
import Link from "next/link";
import {
  BoardFootnote,
  CELL_SLOT,
  FIXED_GROUP_LABEL,
  ROW_HEADER,
  RatesBoardSkeleton,
  RatesUnavailable,
  TableCard,
} from "./RatesBoardParts";
import { indexRateLabel, venueIcon } from "./labels";
import { EYEBROW, TEXT_1, TEXT_2, TEXT_3 } from "~~/components/landing/UseCaseSection";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { type RatesBoardCell, type RatesBoardRow, useHomeRatesBoard } from "~~/hooks/useHomeRatesBoard";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import { formatPctWad } from "~~/utils/fixedRateLoan/format";
import { formatSwapTerm, useCurrentReferenceRate } from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/**
 * The live half of the homepage "Today's rates" board. LandingRatesBoard loads this module only once the section
 * nears the viewport, so neither its code nor its reads cost anything above the fold.
 *
 * Missing data is never drawn as "--" or "0%": a cell without a rate is left empty, and a board with no rates at
 * all falls back to a one-line notice under the heading.
 */

/** A rate figure. Signed: 0 and negatives are real quotes, so only `undefined` means "no number". */
const RATE_TEXT = "font-mono tabular-nums";

/** Links here opt out of Aurora's global accent `a` rule via `list-row-press` (it also adds a press tint on touch). */
const RATE_LINK = `list-row-press font-bold ${TEXT_1} transition-colors hover:text-[var(--l-accent-ink)]`;

/** Venue logo with the token badged on its corner, as on the /markets cards (MarketCardHeader). */
const IndexIcon = ({ description, symbol }: { description: string; symbol: string | undefined }) => {
  const venue = venueIcon(description);
  const token = symbol ? TOKEN_IMAGES[symbol.toLowerCase()] : undefined;
  return (
    <span className="relative h-9 w-9 shrink-0" aria-hidden="true">
      {venue ? (
        <Image src={venue} alt="" width={36} height={36} className="rounded-lg" />
      ) : (
        <span className="block h-9 w-9 rounded-lg bg-base-300" />
      )}
      {token && (
        <Image
          src={token}
          alt=""
          width={16}
          height={16}
          className="absolute -bottom-1 -right-1 rounded-full ring-2 ring-base-100"
        />
      )}
    </span>
  );
};

/** What a row tracks: "USDC" over "Aave V3 borrow rate". */
const useRowLabel = (row: RatesBoardRow) => {
  const { oracleDescription, isLoadingDescription } = useOracleDescription(row.referenceRateOracle);
  return {
    description: oracleDescription,
    descriptionLoading: isLoadingDescription,
    rateLabel: indexRateLabel(oracleDescription, row.symbol),
  };
};

const RowLabel = ({ row, as: Title }: { row: RatesBoardRow; as: "span" | "h3" }) => {
  const { description, descriptionLoading, rateLabel } = useRowLabel(row);
  return (
    <div className="flex h-11 min-w-0 flex-1 items-center gap-3">
      <IndexIcon description={description} symbol={row.symbol} />
      <div className="grid min-w-0 gap-0.5 text-left">
        {/* Aurora sets every h3 in the display serif; this label reads as body text. */}
        <Title
          className={`m-0 block truncate text-base font-semibold leading-tight [font-family:inherit]! tracking-normal! ${TEXT_1}`}
        >
          {row.symbol ?? rateLabel ?? "Market"}
        </Title>
        {descriptionLoading ? (
          <span className="skeleton block h-3 w-32" aria-hidden="true" />
        ) : (
          rateLabel &&
          row.symbol && <span className={`block truncate text-[13px] leading-tight ${TEXT_3}`}>{rateLabel}</span>
        )}
      </div>
    </div>
  );
};

/** Today's variable rate for the row's index; a skeleton while it loads, nothing if it can't be read. */
const VariableNow = ({ marketId, className = "" }: { marketId: string; className?: string }) => {
  const { referenceRateWad, isLoading } = useCurrentReferenceRate(marketId);
  if (referenceRateWad !== undefined) {
    return <span className={`${RATE_TEXT} ${TEXT_2} ${className}`}>{formatPctWad(referenceRateWad)}</span>;
  }
  return isLoading ? <span className="skeleton block h-5 w-14" aria-hidden="true" /> : null;
};

/**
 * A fixed-rate figure, linked to its market. `position` is the cell's
 * row-major slot in the rows × terms grid, so a market keeps the same slot on the desktop table and the mobile cards.
 */
const FixedRate = ({
  cell,
  row,
  position,
  loading,
  className,
}: {
  cell: RatesBoardCell;
  row: RatesBoardRow;
  position: number;
  loading: boolean;
  className: string;
}) => {
  const marketHref = useMarketHref();
  if (cell.fixedRateWad === undefined) {
    return loading ? <span className="skeleton block h-5 w-14" aria-hidden="true" /> : null;
  }
  const rate = formatPctWad(cell.fixedRateWad);
  const term = formatSwapTerm(cell.termSeconds);
  return (
    <Link
      href={marketHref(cell.marketId)}
      prefetch={false}
      className={`${RATE_TEXT} ${RATE_LINK} ${className}`}
      aria-label={`${row.symbol ?? "Market"} ${term} fixed rate ${rate}. Open market`}
      data-analytics="rates_board_cell_click"
      data-market-id={cell.marketId}
      // Board cells are BUY_FIXED markets (rateType 0).
      {...marketClickAttrs(marketLabel(row.symbol, cell.termSeconds, 0), "rates_board", position)}
    >
      {rate}
    </Link>
  );
};

const DesktopTable = ({ rows, terms, loading }: { rows: RatesBoardRow[]; terms: number[]; loading: boolean }) => (
  <TableCard>
    {/* Cells link individually, so the row-wide hover tint Aurora gives every table row would mislead. */}
    <table className="table [&_td]:bg-transparent!">
      <caption className="sr-only">
        Today&apos;s fixed rate for each market by term, next to the variable rate it tracks
      </caption>
      {/* Column groups give the "Fixed rate, by term" header (scope="colgroup") the term columns to cover. */}
      <colgroup span={2} />
      <colgroup span={terms.length} />
      <thead>
        <tr>
          <td colSpan={2} />
          <th scope="colgroup" colSpan={terms.length} className="text-center">
            {FIXED_GROUP_LABEL}
          </th>
        </tr>
        <tr>
          <th scope="col">Market</th>
          <th scope="col" className="text-right">
            Variable now*
          </th>
          {terms.map(t => (
            <th key={t} scope="col" className="text-right">
              {formatSwapTerm(t)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, r) => (
          <tr key={row.key}>
            <th scope="row" className={ROW_HEADER}>
              <RowLabel row={row} as="span" />
            </th>
            <td>
              <div className={CELL_SLOT}>
                <VariableNow marketId={row.anchorMarketId} className="text-base" />
              </div>
            </td>
            {terms.map((t, col) => {
              const cell = row.cells.find(c => c.termSeconds === t);
              return (
                <td key={t}>
                  <div className={CELL_SLOT}>
                    {cell && (
                      <FixedRate
                        cell={cell}
                        row={row}
                        position={r * terms.length + col + 1}
                        loading={loading}
                        className="-mr-3 inline-flex h-11 items-center rounded-lg px-3 text-base hover:bg-[var(--l-glass-hover)]"
                      />
                    )}
                  </div>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  </TableCard>
);

const MobileCards = ({ rows, terms, loading }: { rows: RatesBoardRow[]; terms: number[]; loading: boolean }) => (
  <ul className="m-0 grid list-none gap-4 p-0 md:hidden">
    {rows.map((row, r) => {
      // Terms with a rate, or every term while rates load (as skeleton chips). A term whose own read failed is left
      // out (plan §6: hide that cell), so in that rare case the chip grid can lose a row; a whole failed batch is the
      // "error" state instead.
      const cells = loading ? row.cells : row.cells.filter(c => c.fixedRateWad !== undefined);
      return (
        <li key={row.key} className="card">
          <div className="card-body gap-4 p-4">
            <div className="flex items-center gap-3">
              <RowLabel row={row} as="h3" />
              <div className="shrink-0 text-right">
                <p className={`m-0 ${EYEBROW}`}>Variable now*</p>
                <div className="mt-1 flex h-6 items-center justify-end">
                  <VariableNow marketId={row.anchorMarketId} className="text-[17px]" />
                </div>
              </div>
            </div>
            {cells.length > 0 && (
              <>
                <p className={`m-0 ${EYEBROW}`}>{FIXED_GROUP_LABEL}</p>
                <ul className="m-0 grid list-none grid-cols-2 gap-2 p-0">
                  {cells.map(cell => (
                    <li key={cell.termSeconds} className="group relative">
                      <div className="flex h-14 items-center justify-between gap-2 rounded-xl border border-[var(--l-glass-border)] px-3 transition-colors group-hover:border-[var(--l-glass-border-hover)] group-hover:bg-[var(--l-glass-hover)]">
                        <span className={`text-sm ${TEXT_2}`}>{formatSwapTerm(cell.termSeconds)}</span>
                        <FixedRate
                          cell={cell}
                          row={row}
                          position={r * terms.length + terms.indexOf(cell.termSeconds) + 1}
                          loading={loading}
                          // The link's overlay spans the whole chip, so the tap target (and focus ring) is the chip, 56px tall.
                          className="text-base after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:shadow-none! focus-visible:after:ring-2 focus-visible:after:ring-[var(--l-accent-ink)]"
                        />
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </li>
      );
    })}
  </ul>
);

export default function RatesBoardLive({
  onEmptyChange,
}: {
  /** Reports "no listed markets", so the section can hide itself. */
  onEmptyChange: (empty: boolean) => void;
}) {
  const board = useHomeRatesBoard();
  const empty = board.status === "empty";

  useEffect(() => {
    onEmptyChange(empty);
  }, [empty, onEmptyChange]);

  if (board.status === "loading") return <RatesBoardSkeleton />;
  if (board.status === "empty") return null;
  if (board.status === "error") return <RatesUnavailable>Live rates are unavailable right now.</RatesUnavailable>;

  return (
    <div>
      <DesktopTable rows={board.rows} terms={board.terms} loading={board.fixedRatesLoading} />
      <MobileCards rows={board.rows} terms={board.terms} loading={board.fixedRatesLoading} />
      <BoardFootnote updatedAt={board.fixedRatesLoading ? undefined : board.fixedRatesUpdatedAt} />
    </div>
  );
}
