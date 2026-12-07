import type { ReactNode } from "react";
import { EYEBROW, TEXT_3 } from "~~/components/landing/UseCaseSection";
import { REFERENCE_LOAN_TOKENS } from "~~/utils/fixedRateLoan/referenceSize";

/**
 * Shared shells for the homepage rates board, so the skeleton, the live board and the empty states occupy the same
 * boxes: every desktop cell holds an h-11 slot and every mobile term chip is h-14, loaded or not, so numbers
 * arriving late shift nothing.
 *
 * LandingRatesBoard imports this module statically, so it stays light: React, the section's class tokens and the
 * dependency-free `referenceSize`. Never import `termRates` or the `~~/hooks/scaffold-eth` barrel here: they pull
 * wagmi and the deployed-contracts bundle into the homepage's first load. Row labels and venue logos live in
 * ./labels, which only the lazily loaded RatesBoardLive imports.
 */

/** "$10k": the size every fixed rate on the board is priced at (the same reference size /borrow quotes terms at). */
const REFERENCE_SIZE_LABEL = `$${Number(REFERENCE_LOAN_TOKENS) / 1000}k`;

/** ms since epoch → "14:05", in UTC so every visitor reads the same stamp. */
const formatUtcTime = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/**
 * Aurora styles every `.table th` as mono uppercase 11px (globals.aurora.css), unlayered, which suits the column
 * headers but not a row's market label. These important utilities restore body text on row headers.
 */
export const ROW_HEADER = "[font-family:inherit]! text-[15px]! font-normal! normal-case! tracking-normal! text-left";

/** One fixed-height slot inside a desktop cell. */
export const CELL_SLOT = "flex h-11 items-center justify-end";

/** The board's surface: a glass card around the desktop table (DaisyUI card + Aurora's table-card shell). */
export const TableCard = ({ children }: { children: ReactNode }) => (
  <div className="card table-card hidden md:block">
    <div className="card-body overflow-x-auto p-0">{children}</div>
  </div>
);

/** Group label over the term columns, and the per-column headers. */
export const FIXED_GROUP_LABEL = "Fixed rate, by term";

/**
 * The basis every number on the board shares. Fixed rates come from `Views.calculateSwapRate` (base rate plus pool
 * fee plus risk premium, no protocol fee: Views.sol:539-553) at the reference size. It is a simple annual rate: a
 * BUY_FIXED swap settles its fixed leg as `calculateSwapPayment(notional, swapRate, duration)` (Utils.sol:1084-1086),
 * which is linear, notional × |rate| × elapsed / year (SwapFormulas.sol:510-521). "Variable now" is
 * `useCurrentReferenceRate`: the index growth since the protocol last recorded it, annualised, so it is a recent
 * average whose window varies; its fallback is a 15-minute window. Neither is "spot".
 *
 * The "as of" sentence is always laid out, invisible until there is a stamp, so its arrival never adds a line.
 */
export const BoardFootnote = ({ updatedAt }: { updatedAt?: number }) => (
  <p className={`m-0 mt-4 text-xs leading-relaxed ${TEXT_3}`}>
    Fixed: from, on {REFERENCE_SIZE_LABEL}, before protocol fee; a simple annual rate. *Variable now: the rate each
    market tracks, as an APR averaged over a recent window of its onchain index.
    <span className={`tabular-nums ${updatedAt === undefined ? "invisible" : ""}`}>
      {" "}
      Fixed rates as of {updatedAt === undefined ? "00:00" : formatUtcTime(updatedAt)} UTC.
    </span>
  </p>
);

/** Rates can't be shown (failed read, or a network with no listed markets): heading and buttons stay, numbers go. */
export const RatesUnavailable = ({ children }: { children: ReactNode }) => (
  <div className="card">
    <div className={`card-body p-5 text-sm sm:p-6 ${TEXT_3}`}>
      <p className="m-0">{children}</p>
    </div>
  </div>
);

const SKELETON_ROWS = 2;
const SKELETON_TERMS = 3;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/**
 * Loading state at the final size: the mainnet catalogue is two rate indexes by three loan terms (30, 60 and 90 days;
 * the 1-day markets are not on the board), so the skeleton draws that grid and real rows replace it in place.
 */
export const RatesBoardSkeleton = () => (
  <div aria-busy="true">
    <span className="sr-only">Loading today&apos;s rates</span>
    <TableCard>
      <table className="table" aria-hidden="true">
        <thead>
          <tr>
            <td colSpan={2} />
            <th colSpan={SKELETON_TERMS} className="text-center">
              {FIXED_GROUP_LABEL}
            </th>
          </tr>
          <tr>
            <th>Market</th>
            <th className="text-right">Variable now*</th>
            {range(SKELETON_TERMS).map(i => (
              <th key={i} className="text-right">
                <span className="skeleton ml-auto block h-3 w-12" />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {range(SKELETON_ROWS).map(r => (
            <tr key={r}>
              <th className={ROW_HEADER}>
                <div className="flex h-11 items-center gap-3">
                  <span className="skeleton h-9 w-9 shrink-0 rounded-lg" />
                  <span className="grid gap-1.5">
                    <span className="skeleton h-4 w-14" />
                    <span className="skeleton h-3 w-32" />
                  </span>
                </div>
              </th>
              {range(SKELETON_TERMS + 1).map(c => (
                <td key={c}>
                  <div className={CELL_SLOT}>
                    <span className="skeleton h-5 w-14" />
                  </div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </TableCard>

    <ul className="m-0 grid list-none gap-4 p-0 md:hidden" aria-hidden="true">
      {range(SKELETON_ROWS).map(r => (
        <li key={r} className="card">
          <div className="card-body gap-4 p-4">
            <div className="flex h-11 items-center gap-3">
              <span className="skeleton h-9 w-9 shrink-0 rounded-lg" />
              <span className="grid flex-1 gap-1.5">
                <span className="skeleton h-4 w-14" />
                <span className="skeleton h-3 w-32" />
              </span>
              <span className="skeleton h-8 w-16" />
            </div>
            <p className={`m-0 ${EYEBROW}`}>{FIXED_GROUP_LABEL}</p>
            <div className="grid grid-cols-2 gap-2">
              {range(SKELETON_TERMS).map(c => (
                <span key={c} className="skeleton h-14 rounded-xl" />
              ))}
            </div>
          </div>
        </li>
      ))}
    </ul>
    <BoardFootnote />
  </div>
);
