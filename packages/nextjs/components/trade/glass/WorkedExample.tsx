"use client";

import type { ReactNode } from "react";
import type { WorkedExampleModel } from "~~/components/trade/glass/types";

export type WorkedExampleProps = {
  worked: WorkedExampleModel;
  /** "How it's worked out" (the Amount step's Details, §10.4). The `!canProfit` form keeps its own title. */
  title: string;
  /** The stays line under the key (the amount card and the review). */
  showStays?: boolean;
};

/**
 * The worked-example formula row (§3.8, G2): `42,984 USDC × (6.10% − 5.57%) × 30/365 ≈ +$18.72` (Down: break-even −
 * what-if), the what-if in violet and break-even in teal, then a key line naming both rates so break-even is never an
 * unexplained number beside a fixed rate a point lower ("6.10% what if · 5.57% break-even (fixed 5.56% + fees)"), and
 * the stays line. Always "≈": the result is payoffAtAverage's, never the product of the rounded operands. A what-if
 * past a wall shows the straight-line figure and what it is capped at; the `!canProfit` form is worked at today's rate
 * (amber). It lives in the Amount step's Details (§10.4), never on the glass, the review or the success.
 */
export const WorkedExample = ({ worked, title, showStays = false }: WorkedExampleProps): ReactNode => {
  const today = worked.mode === "today";
  const heading = today ? worked.title : title;
  const rate = <span className={today ? "tg-tone-float" : "tg-tone-avg"}>{worked.rateText}</span>;
  const be = <span className="tg-tone-fixed">{worked.breakEvenText}</span>;
  const spread =
    worked.side === 0 ? (
      <>
        ({rate} − {be})
      </>
    ) : (
      <>
        ({be} − {rate})
      </>
    );
  const gain = worked.resultText.startsWith("+");
  const lostAll = worked.cappedText !== null && !gain;
  const result = <b data-tone={gain ? "gain" : "loss"}>{worked.resultText}</b>;
  const rateWord = today ? "today's rate" : "what if";
  const rateKey = (
    <>
      <span className={today ? "tg-tone-float" : "tg-tone-avg"}>{worked.rateText}</span> {rateWord}
    </>
  );
  // "(fixed 5.56% + fees)" only where fees move break-even off the fixed rate at display precision; where the two
  // read the same, "+ fees" would read as fixed + fees = fixed.
  const beKey = (
    <>
      <span className="tg-tone-fixed">{worked.breakEvenText}</span> break-even
      {worked.breakEvenText === worked.fixedText ? (
        " (the fixed rate)"
      ) : (
        <>
          {" "}
          (fixed {worked.fixedText} {worked.side === 0 ? "+" : "−"} fees)
        </>
      )}
    </>
  );
  return (
    <div className="tg-worked" data-mode={worked.mode}>
      <div className="tg-worked__k">{heading}</div>
      <div className="tg-worked__f">
        {worked.notionalText} × {spread} × {worked.days}/365 ≈{" "}
        {worked.cappedText !== null ? (
          <>
            {worked.cappedText}, capped at {result}
            {lostAll ? ", all lost" : ""}
          </>
        ) : (
          result
        )}
      </div>
      <div className="tg-worked__key">
        {worked.side === 0 ? (
          <>
            {rateKey} · {beKey}
          </>
        ) : (
          <>
            {beKey} · {rateKey}
          </>
        )}
      </div>
      {showStays && worked.staysLine && <p className="tg-worked__stays">{worked.staysLine}</p>}
    </div>
  );
};
