"use client";

import type { ReactNode } from "react";
import { StepBody } from "~~/components/trade/steps/StepBody";
import { ChoiceGroup } from "~~/components/trade/ui/ChoiceRow";
import type { FlowPrimary } from "~~/components/trade/ui/FlowButtons";
import { LearnLink } from "~~/components/trade/ui/LearnLink";
import { rateSymbol } from "~~/components/trade/ui/RateCard";
import { RateCardSource } from "~~/components/trade/ui/RateCardSource";
import type { TradeRateGroup } from "~~/hooks/trade/useTradeCatalogue";

/** The plain hint beside an enabled CTA (hidden on touch screens). */
export const ENTER_HINT = "Enter to continue";

export type RateStepProps = {
  groups: TradeRateGroup[];
  rateKey?: string;
  onRate: (key: string) => void;
  /** The flow's CTA. The step words it: "Continue with USDC", or "Choose a rate" while none is chosen. */
  primary: FlowPrimary;
  /** The flow's chain, for each card's history. */
  chainId: number;
  /** This step's glass card below 1024 px (§6.2); undefined where the aside card is used. */
  glass?: ReactNode;
};

/**
 * Step 1, "Which rate are you watching?" (§4.3, §10.4, png/rate-*): one short line, the glass card on phones, the rates
 * as glass cards in a radiogroup (each with the rate now in amber and its last 30 days), the colour key and the
 * "How it works" link. No drum and no capsule: the selected card is the selection. The arrow keys and typing a name
 * move the choice (each move chooses); the CTA names it.
 */
export const RateStep = ({ groups, rateKey, onRate, primary, chainId, glass }: RateStepProps) => {
  const selected = groups.find(g => g.key === rateKey);
  // One tab stop for the group: the chosen card, or the first one.
  const tabStop = selected?.key ?? groups[0]?.key;

  const cta: FlowPrimary = selected
    ? {
        ...primary,
        label: `Continue with ${rateSymbol(selected)}`,
        hint: primary.disabled || primary.busy ? undefined : ENTER_HINT,
      }
    : { ...primary, label: "Choose a rate", disabled: true, hint: undefined };

  return (
    <StepBody primary={cta}>
      <p className="ts-subtitle ts-step-sub">You trade one of these live borrow rates.</p>
      {glass && <div className="ts-step-glass">{glass}</div>}
      <ChoiceGroup label="Rate to trade" typeAhead className="ts-choices ts-rate-cards">
        {groups.map(g => (
          <RateCardSource
            key={g.key}
            group={g}
            selected={g.key === rateKey}
            onSelect={() => g.key !== rateKey && onRate(g.key)}
            chainId={chainId}
            tabIndex={g.key === tabStop ? 0 : -1}
            stepFocus={g.key === tabStop}
          />
        ))}
      </ChoiceGroup>
      <p className="ts-keyline ts-step-key">
        <span className="ts-swatch" aria-hidden="true" />
        Amber is the live rate
      </p>
      <p className="ts-quiet ts-step-quiet">
        <LearnLink rule="average" label="How it works" step="rate" />
      </p>
    </StepBody>
  );
};
