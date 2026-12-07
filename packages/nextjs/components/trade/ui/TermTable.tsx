"use client";

import { useState } from "react";
import { FaultLine } from "~~/components/trade/FaultLine";
import { ChoiceGroup } from "~~/components/trade/ui/ChoiceRow";
import { TermRow } from "~~/components/trade/ui/TermRow";
import type { TradeRateGroup } from "~~/hooks/trade/useTradeCatalogue";
import type { Side } from "~~/utils/trade/payoff";
import type { RateTerm } from "~~/utils/trade/rateGroups";

/** The chosen side's market for a term, and its id: Up is the long-rate market, Down the short one. */
export const sideMarketOf = (term: RateTerm, side: Side) =>
  side === 0
    ? { market: term.pair.longRateMarket, marketId: term.pair.longRateMarketId }
    : { market: term.pair.shortRateMarket, marketId: term.pair.shortRateMarketId };

export type TermTableProps = {
  group: TradeRateGroup;
  side: Side;
  termSec?: number;
  onTerm: (termSec: number) => void;
  /** The flow's "now" (unix seconds), so the rows' end times agree with the glass; read once per visit if absent. */
  nowSec?: number;
  chainId: number;
  rateFloorWad: bigint | null;
  /** "The 30-day USDC market just closed to new positions…": shown over the table until the next pick. */
  notice: string | null;
  /** Whether a term can be closed early (on the chosen side). */
  earlyExit: (termSec: number) => boolean;
};

/**
 * The term table (§4.5, G10), not tiles: a header `TERM · YOU PAY · ENDS` (`YOU RECEIVE` for Down) and one row per
 * term on offer, a radiogroup named "Term" with one tab stop and the arrow keys (each move chooses). The checked row
 * has the 3 px teal bar. The closed-term notice (`#trade-closed-notice`) sits above it.
 */
export const TermTable = ({
  group,
  side,
  termSec,
  onTerm,
  nowSec: flowNowSec,
  chainId,
  rateFloorWad,
  notice,
  earlyExit,
}: TermTableProps) => {
  const terms = group.terms;
  // One "now" for every row, read once per visit, so the end dates agree and hold still.
  const [mountSec] = useState(() => Math.floor(Date.now() / 1000));
  const nowSec = flowNowSec ?? mountSec;
  const tabStop = terms.some(t => t.termSec === termSec) ? termSec : terms[0]?.termSec;
  return (
    <>
      {notice && (
        <div className="ts-term-notice" id="trade-closed-notice" tabIndex={-1}>
          <FaultLine tone="neutral">{notice}</FaultLine>
        </div>
      )}
      <div className="ts-term-table">
        <div className="ts-term-table__head" aria-hidden="true">
          <span>Term</span>
          <span>{side === 0 ? "You pay" : "You receive"}</span>
          <span>Ends</span>
          <span />
        </div>
        <ChoiceGroup label="Term" typeAhead className="ts-term-table__rows">
          {terms.map(t => {
            const { market, marketId } = sideMarketOf(t, side);
            return (
              <TermRow
                key={t.termSec}
                market={market}
                marketId={marketId}
                chainId={chainId}
                rateFloorWad={rateFloorWad}
                side={side}
                termSec={t.termSec}
                selected={t.termSec === termSec}
                onSelect={() => t.termSec !== termSec && onTerm(t.termSec)}
                earlyExit={earlyExit(t.termSec)}
                tabIndex={t.termSec === tabStop ? 0 : -1}
                nowSec={nowSec}
                stepFocus={t.termSec === tabStop}
              />
            );
          })}
        </ChoiceGroup>
      </div>
    </>
  );
};
