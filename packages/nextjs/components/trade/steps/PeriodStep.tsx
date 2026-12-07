"use client";

import type { ReactNode } from "react";
import {
  NO_EARLY_EXIT_LINE,
  earlyExitCutsLossLine,
  earlyExitFeeLine,
  isTightLeverage,
  termLabel,
} from "~~/components/trade/labels";
import { earlyCloseRisk } from "~~/components/trade/steps/DirectionStep";
import { ENTER_HINT } from "~~/components/trade/steps/RateStep";
import { StepBody } from "~~/components/trade/steps/StepBody";
import { Details } from "~~/components/trade/ui/Details";
import type { FlowPrimary } from "~~/components/trade/ui/FlowButtons";
import { TermTable, sideMarketOf } from "~~/components/trade/ui/TermTable";
import { useEarlyExitGainCapped } from "~~/hooks/trade/useEarlyExitGainCapped";
import type { TradeRateGroup } from "~~/hooks/trade/useTradeCatalogue";
import type { Side } from "~~/utils/trade/payoff";

export type PeriodStepProps = {
  group: TradeRateGroup;
  side: Side;
  termSec?: number;
  onTerm: (termSec: number) => void;
  /** The flow's "now" for this visit (unix seconds), shared with the glass so the end times agree. */
  nowSec?: number;
  onContinue: () => void;
  chainId: number;
  /** The rate's floor for each row's preview. */
  rateFloorWad: bigint | null;
  /** "The 30-day USDC market just closed…", shown over the table until the next pick. */
  notice: string | null;
  /** Whether a term can be closed early on the chosen side. */
  earlyExit: (termSec: number) => boolean;
  /** That term's early-exit fee (WAD fraction of the result), for what closing early costs. */
  earlyExitFee: (termSec: number) => bigint;
  /**
   * The protocol charges a fee up front (the side's preview has a protocol fee rate): the early-exit example is then
   * worked on what is settled, which leaves that fee out (labels.earlyExitExample, round 4).
   */
  protocolFee: boolean;
  /** This step's glass card below 1024 px (§6.2); undefined where the aside card is used. */
  glass?: ReactNode;
};

/**
 * Step 3, "Choose how long it runs." (§4.5, §10.4, png/term-*): what a term settles on; the glass card on phones; the
 * term table (each term's own fixed rate for the chosen side, its end date, and the "No early exit" tag); then Details:
 * that each term has its own fixed rate, that a sharp move can still close it early (amendment 1, A2), what happens
 * when it ends, and what closing the chosen term early costs. The top of the glass holds the term; no sand words here.
 */
export const PeriodStep = ({
  group,
  side,
  termSec,
  onTerm,
  nowSec,
  onContinue,
  chainId,
  rateFloorWad,
  notice,
  earlyExit,
  earlyExitFee,
  protocolFee,
  glass,
}: PeriodStepProps) => {
  const terms = group.terms;
  const term = terms.find(t => t.termSec === termSec);

  // A tight market (A2, ≥ 4x) names a smaller move; read from the chosen term's pair.
  const tight = isTightLeverage(term?.pair.longRateMarket.leverageMultiplier);
  const risk = `${earlyCloseRisk(group.rateOwner, side, tight)} can still close it early and lose your whole amount.`;
  // What closing the chosen term early costs, in the review's and the success's own words (labels.earlyExitFeeLine,
  // build r2: "a 25% fee" alone read as 25% of the whole amount), or the short form on a market whose early exit only
  // cuts a loss (read for the chosen term's market; the capped wording while that is not known yet). Nothing until a
  // term is chosen.
  const fee = term ? earlyExitFee(term.termSec) : 0n;
  const canExit = !term || earlyExit(term.termSec);
  const gainCapped = useEarlyExitGainCapped(term ? sideMarketOf(term, side).marketId : "", canExit);
  const symbol = group.symbol ?? "";
  const earlyCloseText = !term
    ? null
    : !canExit
      ? NO_EARLY_EXIT_LINE
      : gainCapped
        ? earlyExitCutsLossLine(fee, symbol, { protocolFee })
        : earlyExitFeeLine(fee, symbol, { protocolFee });

  const primary: FlowPrimary = term
    ? { label: `Continue with ${termLabel(term.termSec)}`, onClick: onContinue, hint: ENTER_HINT }
    : { label: "Choose a term", disabled: true };

  return (
    <StepBody primary={primary}>
      {/* One line at every width (§10.4). That it can still close early is in Details and the compliance notice. */}
      <p className="ts-subtitle ts-step-sub">It settles on {group.rateOwner}&apos;s average over the term.</p>
      {glass && <div className="ts-step-glass">{glass}</div>}
      <TermTable
        group={group}
        side={side}
        termSec={termSec}
        onTerm={onTerm}
        nowSec={nowSec}
        chainId={chainId}
        rateFloorWad={rateFloorWad}
        notice={notice}
        earlyExit={earlyExit}
      />
      <Details>
        <ul className="tr-fine__list">
          <li>Each term has its own fixed rate.</li>
          <li>{risk}</li>
          <li>When it ends, you claim it in Portfolio.</li>
          {earlyCloseText && <li>{earlyCloseText}</li>}
        </ul>
      </Details>
    </StepBody>
  );
};
