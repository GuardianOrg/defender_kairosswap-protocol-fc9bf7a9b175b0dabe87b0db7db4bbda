"use client";

import type { ReactNode } from "react";
import { FaultRegion } from "~~/components/trade/FaultLine";
import { WorkedExample } from "~~/components/trade/glass/WorkedExample";
import type { GlassModel } from "~~/components/trade/glass/types";
import { type OrderParts, currencyPrefix, typedMoney } from "~~/components/trade/labels";
import type { LiveValue } from "~~/components/trade/liveValue";
import { earlyCloseLine } from "~~/components/trade/steps/DirectionStep";
import { ENTER_HINT } from "~~/components/trade/steps/RateStep";
import { StepBody } from "~~/components/trade/steps/StepBody";
import { AmountChips } from "~~/components/trade/ui/AmountChips";
import { Details } from "~~/components/trade/ui/Details";
import type { FlowPrimary } from "~~/components/trade/ui/FlowButtons";
import { WhatIf } from "~~/components/trade/ui/WhatIf";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { type Side, formatAmount } from "~~/utils/trade/payoff";

/** The term's spend bounds right now: whole-token numbers, and base units for the exact ends. */
export type AmountBounds = { min: number; max: number; minBase: bigint; maxBase: bigint };

/** What the Amount step's what-if calculator needs from the flow (§10.3): the glass model, its live value, a commit. */
export type AmountWhatIf = {
  /** TradeFlow's glass model while it is on the Amount step; null otherwise. */
  model: GlassModel | null;
  live: LiveValue<bigint | null>;
  onCommit: (wad: bigint, via: "panel") => void;
};

export type AmountStepProps = {
  amount: string;
  /** Shown dimmed in the field while there is no amount yet ("100" while the starting amount is on its way). */
  placeholder?: string;
  onAmount: (amount: string) => void;
  decimals: number | undefined;
  symbol: string;
  /** Null while the bounds are read, or when the term has no room. */
  bounds: AmountBounds | null;
  /** The bounds are still being read. */
  checking: boolean;
  fault: ReactNode;
  primary: FlowPrimary;
  /** The glass card for this step's slot below 1024 px (§6.2); undefined where the aside card is used. */
  glass?: ReactNode;
  /** The quote's notional, base units: "It backs a 42,984 USDC position"; null until quoted. */
  notional: bigint | null;
  /** The most the wallet can spend, base units, for the Max chip; null while unknown or disconnected. */
  maxSpendBase: bigint | null;
  /** "1,240.00", the wallet's balance; null when not connected. */
  balanceText: string | null;
  /** "$100.01": what the order takes (the quote's totalIn, rounded up), for Details; null until quoted. */
  totalInText: string | null;
  /**
   * "$100.51": the most it can lose, the review's one ceiling (TradeOrder's: what the buy may pull, with its margin
   * for a rate move), rounded up, so this step and the review never name two different "most"s; null until quoted.
   */
  loseText: string | null;
  /** "+$90.88": the most it can make (the quote's bestCaseGain, rounded down); null until quoted. */
  bestCaseText: string | null;
  /** No average makes a gain (`!canProfit`): the figure is the best case, not the most it can make. */
  canProfit: boolean;
  /** What it takes, part by part (labels.orderParts, from the quote); null until quoted. */
  parts: OrderParts | null;
  side: Side;
  /** A2: the term's markets are tight (≥ 4x), so a smaller move closes it early. */
  tight?: boolean;
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
  /** The what-if calculator's inputs (§10.3); left out, the step shows no calculator. */
  whatIf?: AmountWhatIf;
};

/**
 * What an order takes, part by part, figures in bold (final review round): "$83.76 collateral, a $1.68 bounty
 * (returned unless it's liquidated) and a $14.57 protocol fee (never returned)" (labels.orderPartsText's words).
 * Never "small fees": a protocol fee is named with its figure whatever its size. One wording at every width (§10.4, r7:
 * phones once said only "(returned)", which hid that a liquidation keeps the bounty; the split now lives in Details,
 * so the short form saved nothing). `counted` adds that every gain and loss shown already counts the protocol fee, so
 * the fee is never subtracted twice. `num` styles the figures (the review's and the success's `tr-num`).
 */
export const OrderSplit = ({ parts, num, counted }: { parts: OrderParts; num?: string; counted?: boolean }) => (
  <>
    <b className={num}>{parts.collateral}</b> collateral{parts.fee ? "," : " and"} a{" "}
    <b className={num}>{parts.bounty}</b> bounty (returned unless it&apos;s liquidated)
    {parts.fee && (
      <>
        {" "}
        and a <b className={num}>{parts.fee}</b> protocol fee (never returned
        {counted && ", and already counted in every gain and loss shown"})
      </>
    )}
  </>
);

/** Money text without trailing zero cents ("$100.00" → "$100"), to compare with a typed amount. */
const wholeCents = (text: string) => text.replace(/\.00(?=\s|$)/, "");

/** A labelled figure (§10.4): a mono caps label over its value; a skeleton until the order is quoted. */
const Figure = ({ label, value, tone }: { label: string; value: string | null; tone?: "gain" }) => (
  <div className="ts-amount-fig">
    <dt className="ts-amount-fig__k">{label}</dt>
    <dd className="ts-amount-fig__v" data-tone={tone}>
      {value ?? <span className="ts-amount-fig__wait skeleton" aria-hidden="true" />}
    </dd>
  </div>
);

/**
 * Step 4, "Choose your amount." (§10.4, png/amount-*): one line ("You can lose all of it, even before the end."), the
 * always-on amount field with the token and the wallet's balance, the quick-amount chips, two labelled figures (the
 * most you can lose and the most you can make), the optional what-if calculator (§10.3, ui/WhatIf), the one fault
 * line, on phones the glass card (the walls, the outcome rows and the violet line, which drags), and one closed
 * Details: what the order takes part by part, the position it backs, how it can end early, and the worked example at
 * the what-if with its stays line. Enter in the field presses the CTA, as it does anywhere else on the step.
 *
 * Every figure comes from the order's quote (TradeOrder: `loseText`, `totalInText`, `bestCaseText`, `notional`). An
 * amount is kept as typed, in bounds or not; the order shows the fault and never clamps it.
 */
export const AmountStep = ({
  amount,
  placeholder,
  onAmount,
  decimals,
  symbol,
  bounds,
  checking,
  fault,
  primary,
  glass,
  notional,
  maxSpendBase,
  balanceText,
  totalInText,
  loseText,
  bestCaseText,
  canProfit,
  parts,
  side,
  tight = false,
  rateOwner,
  whatIf,
}: AmountStepProps) => {
  const dec = decimals ?? 6;
  const typed = Number(amount) > 0 ? typedMoney(amount, symbol) : null;
  const exact = totalInText !== null && typed !== null && wholeCents(totalInText) === typed;
  const takesShown = exact ? typed : totalInText;
  const prefix = currencyPrefix(symbol);
  // What the difference is settled against: the whole order, or with a protocol fee (which never comes back), only
  // the collateral (round 4: "your $100.01" contradicted "a $14.57 protocol fee (never returned)" beside it).
  const settledAgainst = parts?.fee ? `your ${parts.collateral} collateral` : `your ${takesShown}`;
  // The worked example at the committed what-if (the glass model's), for Details.
  const worked = whatIf?.model?.worked ?? null;

  const cta: FlowPrimary = {
    ...primary,
    hint: primary.disabled || primary.busy ? undefined : (primary.hint ?? ENTER_HINT),
  };

  return (
    <StepBody primary={cta}>
      <p className="ts-subtitle ts-step-sub">You can lose all of it, even before the end.</p>
      <div className="ts-amount">
        <label className="ts-amount__field">
          {prefix && (
            <span className="ts-amount__prefix" aria-hidden="true">
              {prefix}
            </span>
          )}
          <LocaleNumberInput
            value={amount}
            onValueChange={onAmount}
            maxDecimals={decimals}
            placeholder={placeholder ?? "0"}
            aria-label={`Amount in ${symbol}`}
            enterKeyHint="go"
            autoComplete="off"
            spellCheck={false}
            data-step-focus
            className="ts-amount__input"
            onFocus={e => e.currentTarget.select()}
            onKeyDown={e => {
              // The flow's Enter shortcut skips fields, so the field presses the step's CTA itself.
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (!primary.disabled && !primary.busy) primary.onClick?.();
            }}
          />
          <span className="ts-amount__unit">
            <span className="ts-amount__sym">{symbol}</span>
            <span>Wallet {balanceText ?? "—"}</span>
          </span>
        </label>
        <AmountChips
          amount={amount}
          onAmount={onAmount}
          decimals={decimals}
          symbol={symbol}
          bounds={bounds}
          maxSpendBase={maxSpendBase}
          checking={checking}
        />
      </div>
      <dl className="ts-amount-figs">
        <Figure label="Most you can lose" value={loseText} />
        <Figure
          label={canProfit ? "Most you can make" : "Best case"}
          value={bestCaseText}
          tone={canProfit ? "gain" : undefined}
        />
      </dl>
      {whatIf && <WhatIf rateOwner={rateOwner} model={whatIf.model} live={whatIf.live} onCommit={whatIf.onCommit} />}
      {!bounds && checking && (
        <p className="ts-quiet ts-step-quiet" aria-live="polite">
          Checking this term&apos;s limits…
        </p>
      )}
      <FaultRegion className="ts-amount__fault">{fault && <div>{fault}</div>}</FaultRegion>
      {glass && <div className="ts-step-glass">{glass}</div>}
      <Details>
        <ul className="tr-fine__list">
          {takesShown && notional !== null ? (
            <>
              <li>
                Your order takes <b>{takesShown}</b>
                {exact ? "" : ", the closest amount the pool can price"}:{" "}
                {parts ? <OrderSplit parts={parts} counted /> : "collateral, a bounty and any protocol fee"}.
              </li>
              <li>
                It backs a{" "}
                <b>
                  {formatAmount(notional, dec, "floor", { dp: 0 })} {symbol}
                </b>{" "}
                position. Rates are paid on that size; only the difference is settled, added to or taken from{" "}
                {settledAgainst}.
              </li>
            </>
          ) : (
            <li>Your order takes your amount: collateral, a bounty and any protocol fee.</li>
          )}
          <li>{earlyCloseLine(rateOwner, side, tight)}</li>
        </ul>
        {worked && <WorkedExample worked={worked} title="How it's worked out" showStays />}
      </Details>
    </StepBody>
  );
};
